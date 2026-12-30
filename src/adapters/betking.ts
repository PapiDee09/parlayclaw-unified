// src/adapters/betking.ts — BetKing NG Adapter with Canonical Cross-Matching & WAF Guardrail

import { cacheGetJson, cachePutJson, RequestBudget, safeJson, upstreamFetch } from "../core/http";
import { buildSearchQueries, findBestEvent } from "../core/matcher";
import {
  BookmakerHealth,
  BookResult,
  CanonicalLeg,
  CanonicalSlip,
  GroupedMarketsResponse,
  NormalizedFixture,
  UnresolvedLeg,
} from "../core/schema";
import { formatKickoff } from "./sportybet-ng";
import { BookmakerAdapter, BookRequestInput } from "./types";

const BETKING_CDN = "https://sportsapicdn-desktop.betking.com/api";
const BETKING_HEADERS: Record<string, string> = {
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Origin": "https://www.betking.com",
  "Referer": "https://www.betking.com/sports/s",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

function normalizeBetKingEvent(ev: any): NormalizedFixture {
  const name = String(ev?.ItemName || ev?.MatchName || "");
  const [home = name, away = ""] = name.split(/\s*-\s*|\s+vs\.?\s+/i);
  const startMs = ev?.ItemDate ? Date.parse(ev.ItemDate) : undefined;
  return {
    eventId: String(ev?.ItemID || ev?.MatchId || ""),
    sport: "football",
    sportId: "sr:sport:1",
    league: String(ev?.TournamentName || ev?.CategoryName || "BetKing NG"),
    kickoff: formatKickoff(Number.isFinite(startMs) ? startMs : undefined),
    kickoffMs: Number.isFinite(startMs) ? startMs : undefined,
    homeTeam: home.trim(),
    awayTeam: away.trim(),
  };
}

export class BetKingAdapter implements BookmakerAdapter {
  readonly id = "betking" as const;
  readonly name = "BetKing NG";
  readonly live = true;

  async health(budget: RequestBudget): Promise<BookmakerHealth> {
    const cached = await cacheGetJson<BookmakerHealth>("health/betking");
    if (cached) return { ...cached, cached: true };

    const { res } = await upstreamFetch(
      `${BETKING_CDN}/feeds/prematch/en/4/0/0/0?_t=${Date.now()}`,
      BETKING_HEADERS,
      budget
    );

    if (!res || res.status === 403) {
      const payload: BookmakerHealth = {
        bookmaker: this.id,
        reachable: false,
        wafBlocked: true,
        fixtureCount: 0,
        upstreamStatus: res?.status || 403,
        error: "BetKing WAF blocked Cloudflare Worker edge IP (HTTP 403)",
        timestamp: new Date().toISOString(),
      };
      await cachePutJson("health/betking", payload, 30);
      return payload;
    }

    const json = await safeJson(res);
    if (res.ok && !json?.__nonJson) {
      const total = Number(json?.TotalNoOfItems) || (Array.isArray(json?.AreaMatches) ? json.AreaMatches.length : 0);
      const payload: BookmakerHealth = {
        bookmaker: this.id,
        reachable: true,
        wafBlocked: false,
        fixtureCount: total,
        upstreamStatus: res.status,
        error: total === 0 ? "BetKing CDN reachable (region-scoped feed returned 0 items from edge IP)" : undefined,
        timestamp: new Date().toISOString(),
      };
      await cachePutJson("health/betking", payload, 30);
      return payload;
    }

    return {
      bookmaker: this.id,
      reachable: false,
      wafBlocked: res.status === 403,
      fixtureCount: 0,
      upstreamStatus: res.status,
      error: "BetKing feed returned non-JSON or unavailable status",
      timestamp: new Date().toISOString(),
    };
  }

  async search(query: string, budget: RequestBudget): Promise<NormalizedFixture[]> {
    const clean = query.trim();
    if (!clean) return [];
    const { res } = await upstreamFetch(
      `${BETKING_CDN}/feeds/prematch/search/en/4?searchTerm=${encodeURIComponent(clean)}`,
      BETKING_HEADERS,
      budget
    );
    if (!res || !res.ok) return [];
    const json = await safeJson(res);
    if (json?.__nonJson) return [];
    const matches: any[] = json?.AreaMatches || json?.Matches || [];
    return matches.map(normalizeBetKingEvent).filter((f) => Boolean(f.eventId));
  }

  async getMarkets(eventId: string, _budget: RequestBudget): Promise<GroupedMarketsResponse> {
    return { bookmaker: this.id, eventId, totalOptions: 0, groups: {}, options: [] };
  }

  async decodeCode(code: string, budget: RequestBudget): Promise<CanonicalSlip> {
    const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleanCode) throw new Error("Please enter a valid BetKing booking code.");

    const { res } = await upstreamFetch(
      `${BETKING_CDN}/betting/bookbet/en/4/${encodeURIComponent(cleanCode)}`,
      BETKING_HEADERS,
      budget
    );
    if (!res || res.status === 403 || res.status === 404) {
      throw new Error(
        `BetKing NG coupon endpoint unavailable/region-restricted from edge IP (HTTP ${res?.status || 403}). SportyBet NG and MSport NG remain fully operational.`
      );
    }
    const json = await safeJson(res);
    if (json?.__nonJson || !Array.isArray(json?.Selections || json?.Bets)) {
      throw new Error(`Could not decode BetKing code "${cleanCode}" (HTTP ${res.status}).`);
    }

    const items: any[] = json.Selections || json.Bets || [];
    const legs: CanonicalLeg[] = items.map((s, i) => {
      const fx = normalizeBetKingEvent(s);
      const odds = parseFloat(s?.Odds) || 1.0;
      const pick = String(s?.SelectionName || s?.OutcomeName || "Selection");
      return {
        id: `bk_${i + 1}`,
        raw: `${fx.homeTeam} vs ${fx.awayTeam} — ${pick}`,
        sport: fx.sport,
        sportId: fx.sportId,
        league: fx.league,
        kickoff: fx.kickoff,
        kickoffMs: fx.kickoffMs,
        homeTeam: fx.homeTeam,
        awayTeam: fx.awayTeam,
        matchName: `${fx.homeTeam} vs ${fx.awayTeam}`,
        marketType: "CUSTOM",
        sourceBookmaker: this.id,
        sourceEventId: fx.eventId,
        status: odds > 1 ? "active" : "suspended",
        lockedSelection: {
          bookmaker: this.id,
          eventId: fx.eventId,
          marketId: String(s?.MarketId || "0"),
          specifier: null,
          outcomeId: String(s?.SelectionId || "0"),
          pickLabel: pick,
          odds,
          isActive: odds > 1,
        },
      };
    });

    const totalOdds = legs.reduce((a, l) => a * (l.lockedSelection?.odds || 1), 1);
    return {
      sourceBookmaker: this.id,
      sourceCode: cleanCode,
      totalOdds: +totalOdds.toFixed(2),
      legs,
    };
  }

  async book(input: BookRequestInput, budget: RequestBudget): Promise<BookResult> {
    const health = await this.health(budget);
    if (health.wafBlocked || !health.reachable || health.fixtureCount === 0) {
      return {
        bookmaker: this.id,
        bookingCode: null,
        shareURL: null,
        totalOdds: 0,
        summary: { total: (input.legs || []).length, honored: 0, unresolved: (input.legs || []).length },
        honored: [],
        unresolved: (input.legs || []).map((l) => ({
          id: l.id || crypto.randomUUID().slice(0, 8),
          raw: l.raw || l.matchName,
          type: "unmatched_team",
          fixture: null,
          reason: `BetKing NG feed is region-restricted/empty from edge IP (HTTP ${health.upstreamStatus || 200}). Switch Target to SportyBet NG or MSport NG.`,
          availableOptions: [],
        })),
        upstreamStatus: health.upstreamStatus || 200,
        upstreamMessage: health.error,
      };
    }

    const unresolved: UnresolvedLeg[] = [];
    for (const cleg of input.legs || []) {
      const queries = buildSearchQueries(`${cleg.homeTeam} vs ${cleg.awayTeam}`);
      const cands: NormalizedFixture[] = [];
      for (const q of queries.slice(0, 2)) {
        cands.push(...(await this.search(q, budget)));
      }
      const filtered = cleg.kickoffMs
        ? cands.filter((c) => !c.kickoffMs || Math.abs(c.kickoffMs - cleg.kickoffMs!) <= 2 * 3600 * 1000)
        : cands;
      const best = findBestEvent(`${cleg.homeTeam} vs ${cleg.awayTeam}`, filtered.length ? filtered : cands, cleg.sportId);
      unresolved.push({
        id: cleg.id || crypto.randomUUID().slice(0, 8),
        raw: cleg.raw || cleg.matchName,
        type: best ? "unavailable_option" : "unmatched_team",
        fixture: best ? best.fixture : null,
        reason: best ? "Matched on BetKing — select exact market." : "Fixture not found on BetKing NG.",
        availableOptions: [],
      });
    }

    return {
      bookmaker: this.id,
      bookingCode: null,
      shareURL: null,
      totalOdds: 0,
      summary: { total: unresolved.length, honored: 0, unresolved: unresolved.length },
      honored: [],
      unresolved,
      upstreamStatus: 200,
    };
  }
}
