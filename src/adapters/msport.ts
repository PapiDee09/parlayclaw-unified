// src/adapters/msport.ts — Live MSport NG Adapter (Sportradar-aligned: Health, Search, Markets, DecodeCode, Two-Pass Book)

import {
  cacheGetJson,
  cachePutJson,
  isMarketActive,
  isOutcomeActive,
  RequestBudget,
  safeJson,
  upstreamFetch,
} from "../core/http";
import { buildSearchQueries, findBestEvent } from "../core/matcher";
import { parseRawSlip, resolveSportNameToSrId, SR_SPORT_TO_ID } from "../core/parser";
import {
  AvailableOption,
  BookmakerHealth,
  BookResult,
  CanonicalLeg,
  CanonicalSlip,
  GroupedMarketsResponse,
  NormalizedFixture,
  ResolvedLeg,
  UnresolvedLeg,
} from "../core/schema";
import { formatKickoff, groupActiveMarkets } from "./sportybet-ng";
import { BookmakerAdapter, BookRequestInput } from "./types";

const MSPORT_BASE = "https://www.msport.com/api/ng";
const MSPORT_HEADERS: Record<string, string> = {
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Clientid": "web",
  "Operid": "2",
  "Platform": "web",
  "Origin": "https://www.msport.com",
  "Referer": "https://www.msport.com/ng/web",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

function normalizeMsportEvent(ev: any): NormalizedFixture {
  const srId = String(ev?.sportId || "sr:sport:1");
  return {
    eventId: String(ev?.eventId || ""),
    sport: SR_SPORT_TO_ID[srId] || "football",
    sportId: srId,
    league: String(ev?.tournament || ev?.category || ev?.sport || "MSport Live"),
    kickoff: formatKickoff(ev?.startTime),
    kickoffMs: Number(ev?.startTime) || undefined,
    homeTeam: String(ev?.homeTeam || ""),
    awayTeam: String(ev?.awayTeam || ""),
    searchMarkets: Array.isArray(ev?.markets) ? ev.markets : [],
  };
}

export class MSportAdapter implements BookmakerAdapter {
  readonly id = "msport" as const;
  readonly name = "MSport NG";
  readonly live = true;

  async health(budget: RequestBudget): Promise<BookmakerHealth> {
    const cached = await cacheGetJson<BookmakerHealth>("health/msport");
    if (cached && cached.reachable) return { ...cached, cached: true };

    const { res } = await upstreamFetch(
      `${MSPORT_BASE}/facts-center/query/frontend/sports?_t=${Date.now()}`,
      MSPORT_HEADERS,
      budget
    );
    if (!res) {
      return {
        bookmaker: this.id,
        reachable: false,
        wafBlocked: budget.blocked403 >= 3,
        fixtureCount: 0,
        error: "MSport upstream unreachable",
        timestamp: new Date().toISOString(),
      };
    }
    if (res.status === 403) {
      return {
        bookmaker: this.id,
        reachable: false,
        wafBlocked: true,
        fixtureCount: 0,
        upstreamStatus: 403,
        error: "MSport returned HTTP 403",
        timestamp: new Date().toISOString(),
      };
    }
    const json = await safeJson(res);
    const sports: any[] = Array.isArray(json?.data?.sports) ? json.data.sports : [];
    const fixtureCount = sports.reduce((acc, s) => acc + (Number(s?.count) || 0), 0);
    if (res.ok && json?.bizCode === 10000) {
      const payload: BookmakerHealth = {
        bookmaker: this.id,
        reachable: true,
        wafBlocked: false,
        fixtureCount: fixtureCount > 0 ? fixtureCount : sports.length,
        sportsCount: sports.length,
        upstreamStatus: res.status,
        timestamp: new Date().toISOString(),
      };
      await cachePutJson("health/msport", payload, 30);
      return payload;
    }

    return {
      bookmaker: this.id,
      reachable: false,
      fixtureCount: 0,
      upstreamStatus: res.status,
      error: json?.message || "MSport catalog unavailable",
      timestamp: new Date().toISOString(),
    };
  }

  async search(query: string, budget: RequestBudget): Promise<NormalizedFixture[]> {
    const clean = query.trim();
    if (!clean) return [];
    const cacheKey = `msport_search/${encodeURIComponent(clean.toLowerCase())}`;
    const cached = await cacheGetJson<NormalizedFixture[]>(cacheKey);
    if (Array.isArray(cached)) return cached;

    const url = `${MSPORT_BASE}/facts-center/query/frontend/search/event/page/v3?keyword=${encodeURIComponent(clean)}&pageSize=12&_t=${Date.now()}`;
    const { res } = await upstreamFetch(url, MSPORT_HEADERS, budget);
    if (!res || !res.ok) return [];
    const json = await safeJson(res);
    if (json?.__nonJson || json?.bizCode !== 10000) return [];

    const events: any[] = json?.data?.content?.events || [];
    const fixtures: NormalizedFixture[] = [];
    const seen = new Set<string>();
    for (const ev of events) {
      if (ev?.eventId && !seen.has(ev.eventId)) {
        seen.add(ev.eventId);
        fixtures.push(normalizeMsportEvent(ev));
      }
    }
    if (fixtures.length > 0) await cachePutJson(cacheKey, fixtures, 60);
    return fixtures;
  }

  async getMarkets(eventId: string, budget: RequestBudget): Promise<GroupedMarketsResponse> {
    const cacheKey = `msport_mkts/${encodeURIComponent(eventId)}`;
    const cached = await cacheGetJson<GroupedMarketsResponse>(cacheKey);
    if (cached) return cached;

    // Probe key Sportradar markets via MSport market-info (1X2, O/U, DC, GG, Winner, Basketball Total/Spread)
    const probeIds = ["1", "18", "10", "29", "186", "219", "225", "223", "227", "228"];
    const rawMarkets: any[] = [];

    for (const mId of probeIds) {
      const sportId = ["219", "225", "223", "227", "228"].includes(mId)
        ? "sr:sport:2"
        : mId === "186"
          ? "sr:sport:5"
          : "sr:sport:1";
      const url = `${MSPORT_BASE}/facts-center/query/frontend/market-info?eventId=${encodeURIComponent(eventId)}&sportId=${encodeURIComponent(sportId)}&product=3&marketId=${mId}&_t=${Date.now()}`;
      const { res } = await upstreamFetch(url, MSPORT_HEADERS, budget);
      if (!res || !res.ok) continue;
      const json = await safeJson(res);
      if (json?.bizCode !== 10000 || !json?.data) continue;
      const list = Array.isArray(json.data) ? json.data : [json.data];
      for (const m of list) {
        if (m && Array.isArray(m.outcomes)) {
          rawMarkets.push({
            id: String(m.id || mId),
            name: m.description || m.name || `Market ${mId}`,
            desc: m.description || m.name || `Market ${mId}`,
            specifier: m.specifiers || m.specifier || null,
            status: m.status ?? 0,
            outcomes: m.outcomes.map((o: any) => ({
              id: String(o.id),
              desc: o.description || o.desc || "",
              odds: o.odds,
              isActive: o.isActive ?? 1,
            })),
          });
        }
      }
      if (rawMarkets.length >= 6) break;
    }

    const groups = groupActiveMarkets(rawMarkets);
    const options: AvailableOption[] = [
      ...groups["Game Totals"],
      ...groups["Team Totals"],
      ...groups.Spread,
      ...groups.ML,
      ...groups["1X2/DC/GG"],
    ];
    const result: GroupedMarketsResponse = {
      bookmaker: this.id,
      eventId,
      totalOptions: options.length,
      groups,
      options,
    };
    if (options.length > 0) await cachePutJson(cacheKey, result, 45);
    return result;
  }

  async decodeCode(code: string, budget: RequestBudget): Promise<CanonicalSlip> {
    const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleanCode) throw new Error("Please enter a valid MSport NG booking code.");

    const url = `${MSPORT_BASE}/orders/real-sports/order/share/${encodeURIComponent(cleanCode)}?_t=${Date.now()}`;
    const { res } = await upstreamFetch(url, MSPORT_HEADERS, budget);
    if (!res) throw new Error("MSport NG request blocked or budget exhausted.");
    if (res.status === 403) throw new Error("MSport NG returned HTTP 403 (WAF blocked).");
    const json = await safeJson(res);
    if (json?.__nonJson || json?.bizCode !== 10000 || !json?.data) {
      throw new Error(json?.message || `Booking code "${cleanCode}" not found or expired on MSport NG.`);
    }

    const items: any[] = json.data.bettableBetSlip || [];
    const legs: CanonicalLeg[] = [];
    let totalOdds = 1;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const ev = it?.event || {};
      const m = it?.market || {};
      const o = it?.outcome || {};
      const evId = String(ev.eventId || "");
      const srId = String(ev.sportId || "sr:sport:1");
      const sport = SR_SPORT_TO_ID[srId] || "football";
      const homeTeam = String(ev.homeTeam || "Home");
      const awayTeam = String(ev.awayTeam || "Away");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = String(ev.tournament || ev.category || ev.sport || "MSport NG");
      const kickoff = formatKickoff(ev.startTime);
      const mId = String(m.id || "");
      const oId = String(o.id || "");
      const spec = m.specifiers ? String(m.specifiers) : null;
      const pickLabel = String(o.description || `Outcome ${oId}`);
      const odds = parseFloat(o.odds) || 1.0;
      const active = isMarketActive(m) && isOutcomeActive(o) && odds > 1.0;
      if (active) totalOdds *= odds;

      legs.push({
        id: `msp_${i + 1}_${evId.slice(-6)}`,
        raw: `${matchName} — ${pickLabel}`,
        sport,
        sportId: srId,
        league,
        kickoff,
        kickoffMs: Number(ev.startTime) || undefined,
        homeTeam,
        awayTeam,
        matchName,
        marketType: "CUSTOM",
        sourceBookmaker: this.id,
        sourceEventId: evId,
        status: active ? "active" : "suspended",
        lockedSelection: {
          bookmaker: this.id,
          eventId: evId,
          marketId: mId,
          marketName: String(m.description || `Market ${mId}`),
          specifier: spec,
          outcomeId: oId,
          pickLabel,
          odds: +odds.toFixed(2),
          isActive: active,
        },
      });
    }

    return {
      sourceBookmaker: this.id,
      sourceCode: cleanCode,
      shareURL: `https://www.msport.com/ng/web/bookingcode/${cleanCode}`,
      totalOdds: +totalOdds.toFixed(2),
      legs,
    };
  }

  async book(input: BookRequestInput, budget: RequestBudget): Promise<BookResult> {
    const rawText = typeof input.text === "string" ? input.text : "";
    const inputLegs = Array.isArray(input.legs) ? input.legs : [];
    const overrides = Array.isArray(input.overrides) ? input.overrides : [];
    const globalSportHint = resolveSportNameToSrId(input.sport);

    const honored: ResolvedLeg[] = [];
    const unresolved: UnresolvedLeg[] = [];

    // 1. Cross-book CanonicalLeg[] directly (Sportradar IDs from SportyBet NG / MSport transfer 1:1!)
    for (const cleg of inputLegs) {
      const ls = cleg?.lockedSelection;
      if (ls?.eventId && ls?.marketId && ls?.outcomeId && String(ls.eventId).startsWith("sr:match:")) {
        honored.push({
          id: cleg.id || crypto.randomUUID().slice(0, 8),
          raw: cleg.raw || `${cleg.matchName} — ${ls.pickLabel}`,
          eventId: String(ls.eventId),
          sport: cleg.sport || "football",
          sportId: cleg.sportId || "sr:sport:1",
          league: cleg.league || "MSport NG",
          kickoff: cleg.kickoff || "Upcoming",
          homeTeam: cleg.homeTeam || "",
          awayTeam: cleg.awayTeam || "",
          matchName: cleg.matchName || `${cleg.homeTeam} vs ${cleg.awayTeam}`,
          marketId: String(ls.marketId),
          marketName: ls.marketName,
          specifier: ls.specifier ?? null,
          outcomeId: String(ls.outcomeId),
          pickLabel: ls.pickLabel || `Market ${ls.marketId}`,
          odds: Number(ls.odds) || 1.0,
        });
      } else if (cleg?.homeTeam && cleg?.awayTeam) {
        // Fallback: search MSport catalog by team name if source wasn't Sportradar
        const queries = buildSearchQueries(`${cleg.homeTeam} vs ${cleg.awayTeam}`);
        const cands: NormalizedFixture[] = [];
        for (const q of queries.slice(0, 2)) {
          cands.push(...(await this.search(q, budget)));
        }
        const best = findBestEvent(`${cleg.homeTeam} vs ${cleg.awayTeam}`, cands, cleg.sportId);
        if (best) {
          const mk = await this.getMarkets(best.fixture.eventId, budget);
          unresolved.push({
            id: cleg.id || crypto.randomUUID().slice(0, 8),
            raw: cleg.raw || `${cleg.homeTeam} vs ${cleg.awayTeam}`,
            type: "unavailable_option",
            fixture: best.fixture,
            reason: "Matched fixture on MSport NG — pick exact live market below.",
            availableOptions: mk.options.slice(0, 20),
          });
        } else {
          unresolved.push({
            id: cleg.id || crypto.randomUUID().slice(0, 8),
            raw: cleg.raw || `${cleg.homeTeam} vs ${cleg.awayTeam}`,
            type: "unmatched_team",
            fixture: null,
            reason: "Fixture not found on MSport NG.",
            availableOptions: [],
          });
        }
      }
    }

    // 2. Standalone overrides
    for (const ov of overrides) {
      if (ov?.eventId && ov?.marketId && ov?.outcomeId) {
        honored.push({
          id: ov.id || crypto.randomUUID().slice(0, 8),
          raw: ov.raw || ov.pickLabel,
          eventId: String(ov.eventId),
          sport: ov.sport || "football",
          sportId: ov.sportId || "sr:sport:1",
          league: ov.league || "MSport NG",
          kickoff: ov.kickoff || "Upcoming",
          homeTeam: ov.homeTeam || "",
          awayTeam: ov.awayTeam || "",
          matchName: ov.matchName || ov.eventId,
          marketId: String(ov.marketId),
          specifier: ov.specifier ?? null,
          outcomeId: String(ov.outcomeId),
          pickLabel: ov.pickLabel || `Market ${ov.marketId}`,
          odds: Number(ov.odds) || 1.0,
        });
      }
    }

    // 3. Text lines (search MSport catalog + offer live markets or match ML/O-U)
    if (rawText.trim()) {
      const parsed = parseRawSlip(rawText, globalSportHint);
      for (const leg of parsed) {
        const queries = buildSearchQueries(leg.teamQuery);
        const cands: NormalizedFixture[] = [];
        for (const q of queries.slice(0, 2)) {
          cands.push(...(await this.search(q, budget)));
        }
        const best = findBestEvent(leg.teamQuery, cands, leg.sportHint);
        if (!best) {
          unresolved.push({
            id: crypto.randomUUID().slice(0, 8),
            raw: leg.raw,
            type: "unmatched_team",
            fixture: null,
            reason: `Fixture "${leg.teamQuery}" not found on MSport NG.`,
            availableOptions: [],
          });
          continue;
        }
        const mk = await this.getMarkets(best.fixture.eventId, budget);
        unresolved.push({
          id: crypto.randomUUID().slice(0, 8),
          raw: leg.raw,
          type: "unavailable_option",
          fixture: best.fixture,
          reason: "Select the exact MSport NG market option below to lock.",
          availableOptions: mk.options.slice(0, 20),
        });
      }
    }

    // PASS 2: Generate live MSport NG booking code
    let bookingCode: string | null = null;
    let shareURL: string | null = null;
    let upstreamStatus: number | undefined;
    let upstreamMessage: string | undefined;

    if (honored.length > 0) {
      const payload = {
        selections: honored.map((h) => {
          const s: Record<string, string> = {
            eventId: h.eventId,
            marketId: String(h.marketId),
            outcomeId: String(h.outcomeId),
          };
          if (h.specifier) s.specifier = h.specifier;
          return s;
        }),
      };
      const { res } = await upstreamFetch(
        `${MSPORT_BASE}/orders/real-sports/order/share`,
        MSPORT_HEADERS,
        budget,
        { method: "POST", body: JSON.stringify(payload) }
      );
      if (res) {
        upstreamStatus = res.status;
        const json = await safeJson(res);
        bookingCode = json?.__nonJson ? null : json?.data?.shareCode || null;
        shareURL = bookingCode ? `https://www.msport.com/ng/web/bookingcode/${bookingCode}` : null;
        upstreamMessage = json?.__nonJson ? json.snippet : json?.message;
      } else {
        upstreamStatus = 503;
        upstreamMessage = "MSport request blocked or budget exhausted";
      }
    }

    const totalOdds = honored.length
      ? +honored.reduce((acc, h) => acc * (Number(h.odds) || 1), 1).toFixed(2)
      : 0;

    return {
      bookmaker: this.id,
      bookingCode,
      shareURL,
      totalOdds,
      summary: {
        total: honored.length + unresolved.length,
        honored: honored.length,
        unresolved: unresolved.length,
      },
      honored,
      unresolved,
      upstreamStatus,
      upstreamMessage,
    };
  }
}
