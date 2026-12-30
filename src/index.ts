// src/index.ts — ParlayClaw Unified Cloudflare Worker (parlay.rarespace.work + picks.rarespace.work)

import { Bet9jaAdapter } from "./adapters/bet9ja";
import { BetKingAdapter } from "./adapters/betking";
import { MSportAdapter } from "./adapters/msport";
import { SportyBetNgAdapter } from "./adapters/sportybet-ng";
import { BookmakerAdapter } from "./adapters/types";
import { createRequestBudget } from "./core/http";
import { BookmakerId, CanonicalLeg, ResolvedLeg } from "./core/schema";
import { DeeBbModel } from "./models/dee-bb";
import { PredictionModel } from "./models/types";
import { ValueFilterModel } from "./models/value-filter";
import APP_HTML from "./ui/app.html";

const ALLOWED_ORIGINS = new Set([
  "https://parlay.rarespace.work",
  "https://picks.rarespace.work",
  "https://rarespace.work",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
]);

const ADAPTERS: Record<BookmakerId, BookmakerAdapter> = {
  sportybet_ng: new SportyBetNgAdapter(),
  msport: new MSportAdapter(),
  bet9ja: new Bet9jaAdapter(),
  betking: new BetKingAdapter(),
};

const MODELS: Record<string, PredictionModel> = {
  "value-filter": new ValueFilterModel(),
  "value": new ValueFilterModel(),
  "dee-bb": new DeeBbModel(),
};

const MANIFEST = {
  name: "ParlayClaw Unified",
  short_name: "ParlayClaw",
  description:
    "Universal all-sports parlay booker, booking-code Slip Editor (Import/Edit/Rebook), and AI Value Filter — by Rare Space.",
  start_url: "/",
  display: "standalone",
  background_color: "#ffffff",
  theme_color: "#ffffff",
  icons: [
    {
      src: "/icon.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any maskable",
    },
  ],
};

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="112" fill="#000000"/>
  <path d="M132 376 L196 136 L248 136 L184 376 Z" fill="#FFFFFF"/>
  <path d="M236 376 L300 136 L352 136 L288 376 Z" fill="#FFFFFF"/>
  <path d="M340 284 L380 136 L416 136 L376 284 Z" fill="#FFFFFF"/>
  <rect x="334" y="324" width="52" height="52" rx="10" fill="#FFFFFF"/>
</svg>`;

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowOrigin =
    origin && ALLOWED_ORIGINS.has(origin)
      ? origin
      : "https://parlay.rarespace.work";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

function jsonResponse(request: Request, data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request),
    },
  });
}

function getAdapter(id?: string): BookmakerAdapter {
  const key = (id || "sportybet_ng").toLowerCase() as BookmakerId;
  return ADAPTERS[key] || ADAPTERS.sportybet_ng;
}

async function parseRequestJson(request: Request): Promise<{ ok: true; data: any } | { ok: false; snippet: string }> {
  const raw = await request.text();
  if (!raw.trim()) return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, snippet: raw.slice(0, 200) };
  }
}

export interface WorkerEnv {
  RELAY_URL?: string;
  RELAY_SECRET?: string;
}

export default {
  async fetch(request: Request, env?: WorkerEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }

      // PWA Assets
      if (path === "/manifest.json") {
        return new Response(JSON.stringify(MANIFEST), {
          headers: {
            "Content-Type": "application/manifest+json; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
      if (path === "/icon.svg") {
        return new Response(ICON_SVG, {
          headers: {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
          },
        });
      }

      // Single Source-of-Truth UI
      if ((path === "/" || path === "/index.html") && request.method === "GET") {
        return new Response(APP_HTML, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        });
      }

      const relay =
        env?.RELAY_URL && env?.RELAY_SECRET
          ? { url: env.RELAY_URL, secret: env.RELAY_SECRET }
          : undefined;
      const budget = createRequestBudget(42, relay);

      // GET /api/health (and /health) — Live per-adapter status for sportybet_ng, msport, bet9ja, betking
      if ((path === "/api/health" || path === "/health") && request.method === "GET") {
        const [sb, ms, b9, bk] = await Promise.all([
          ADAPTERS.sportybet_ng.health(createRequestBudget(12, relay)),
          ADAPTERS.msport.health(createRequestBudget(10, relay)),
          ADAPTERS.bet9ja.health(createRequestBudget(6, relay)),
          ADAPTERS.betking.health(createRequestBudget(6, relay)),
        ]);
        return jsonResponse(request, {
          ...sb,
          app: "parlayclaw-unified",
          version: "4.4.1",
          relayConfigured: Boolean(relay),
          adapterHealth: {
            sportybet_ng: sb,
            msport: ms,
            bet9ja: b9,
            betking: bk,
          },
          adapters: Object.values(ADAPTERS).map((a) => ({ id: a.id, name: a.name, live: a.live })),
          models: [
            { id: "value-filter", name: "Value Filter (All-Sports)", ready: true },
            { id: "dee-bb", name: "DEE BB (Basketball Analytics)", ready: true },
          ],
        });
      }

      // GET /api/search?q=...
      if (path === "/api/search" && request.method === "GET") {
        const q = url.searchParams.get("q") || "";
        const adapter = getAdapter(url.searchParams.get("bookmaker") || "sportybet_ng");
        const fixtures = await adapter.search(q, budget);
        return jsonResponse(request, { bookmaker: adapter.id, query: q, count: fixtures.length, fixtures });
      }

      // GET /api/markets?bookmaker=...&eventId=...
      if (path === "/api/markets" && request.method === "GET") {
        const eventId = (url.searchParams.get("eventId") || "").trim();
        if (!eventId) {
          return jsonResponse(request, { error: "Missing required eventId query parameter" }, 400);
        }
        const adapter = getAdapter(url.searchParams.get("bookmaker") || "sportybet_ng");
        const res = await adapter.getMarkets(eventId, budget);
        return jsonResponse(request, res);
      }

      // POST /api/import
      if (path === "/api/import" && request.method === "POST") {
        const parsed = await parseRequestJson(request);
        if (!parsed.ok) {
          return jsonResponse(request, { error: "Invalid JSON body", snippet: parsed.snippet }, 400);
        }
        const sourceBookmaker = parsed.data.sourceBookmaker || parsed.data.bookmaker || "sportybet_ng";
        const code = String(parsed.data.code || "").trim();
        if (!code) {
          return jsonResponse(request, { error: "Please provide a booking code in { code }" }, 400);
        }
        const adapter = getAdapter(sourceBookmaker);
        try {
          const slip = await adapter.decodeCode(code, budget);
          return jsonResponse(request, { success: true, ...slip });
        } catch (err: any) {
          return jsonResponse(
            request,
            { success: false, sourceBookmaker: adapter.id, error: String(err?.message || err) },
            404
          );
        }
      }

      // POST /api/book (and /book)
      if ((path === "/api/book" || path === "/book") && request.method === "POST") {
        const parsed = await parseRequestJson(request);
        if (!parsed.ok) {
          return jsonResponse(request, { error: "Invalid JSON body", snippet: parsed.snippet }, 400);
        }
        const body = parsed.data;
        const targetBookmaker = body.targetBookmaker || body.bookmaker || "sportybet_ng";
        const adapter = getAdapter(targetBookmaker);

        const text = typeof body.text === "string" ? body.text : "";
        const legs: CanonicalLeg[] = Array.isArray(body.legs) ? body.legs : [];
        const overrides: ResolvedLeg[] = Array.isArray(body.overrides) ? body.overrides : [];

        if (!text.trim() && !legs.length && !overrides.length) {
          return jsonResponse(
            request,
            { error: "Provide at least one line in text, legs, or overrides" },
            400
          );
        }

        const result = await adapter.book(
          { text, sport: body.sport, legs, overrides },
          budget
        );
        return jsonResponse(request, result);
      }

      // POST /api/predict
      if (path === "/api/predict" && request.method === "POST") {
        const parsed = await parseRequestJson(request);
        if (!parsed.ok) {
          return jsonResponse(request, { error: "Invalid JSON body", snippet: parsed.snippet }, 400);
        }
        const body = parsed.data;
        const modelKey = String(body.model || "value-filter").toLowerCase();
        const model = MODELS[modelKey] || MODELS["value-filter"];
        const targetBookmaker = (String(body.targetBookmaker || "sportybet_ng").toLowerCase() as BookmakerId);
        const autoBook = body.autoBook !== false;

        const result = await model.predict(
          {
            targetOdds: body.targetOdds,
            maxLegs: body.maxLegs,
            minProb: body.minProb,
            maxOdds: body.maxOdds,
            sports: body.sports,
            markets: body.markets,
            tier: body.tier || "all",
            excludeEventIds: Array.isArray(body.excludeEventIds) ? body.excludeEventIds : [],
            nonce: body.nonce ?? Date.now(),
            includeVirtuals: Boolean(body.includeVirtuals),
            targetBookmaker,
            autoBook,
          },
          budget
        );

        // If targetBookmaker is a non-SportyBet hub (e.g. msport, bet9ja), book through its adapter
        if (autoBook && result.success && result.picks.length > 0 && targetBookmaker !== "sportybet_ng") {
          const adapter = getAdapter(targetBookmaker);
          const booked = await adapter.book({ legs: result.picks }, budget);
          result.bookingCode = booked.bookingCode;
          result.shareURL = booked.shareURL;
          if (!booked.bookingCode && booked.upstreamMessage) {
            result.message = booked.upstreamMessage;
          }
        }

        return jsonResponse(request, result);
      }

      return jsonResponse(request, { error: "Not found", path }, 404);
    } catch (err: any) {
      return new Response(
        JSON.stringify({
          error: String(err?.message || err),
          stack: String(err?.stack || ""),
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...corsHeaders(request),
          },
        }
      );
    }
  },
};
