// src/adapters/bet9ja.ts — Bet9ja NG Adapter with Canonical Cross-Matching & WAF Guardrail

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

const BET9JA_BASE = "https://sports.bet9ja.com/desktop/feapi/PalimpsestAjax";
const BET9JA_HEADERS: Record<string, string> = {
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Origin": "https://sports.bet9ja.com",
  "Referer": "https://sports.bet9ja.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

function normalizeBet9jaEvent(ev: any): NormalizedFixture {
  const name = String(ev?.DS || ev?.Name || "");
  const [home = name, away = ""] = name.split(/\s*-\s*|\s+vs\.?\s+/i);
  const startMs = ev?.STARTDATE ? Date.parse(ev.STARTDATE) : undefined;
  return {
    eventId: String(ev?.ID || ev?.EventId || ""),
    sport: "football",
    sportId: "sr:sport:1",
    league: String(ev?.G_DS || ev?.TournamentName || "Bet9ja"),
    kickoff: formatKickoff(Number.isFinite(startMs) ? startMs : undefined),
    kickoffMs: Number.isFinite(startMs) ? startMs : undefined,
    homeTeam: home.trim(),
    awayTeam: away.trim(),
  };
}

export class Bet9jaAdapter implements BookmakerAdapter {
  readonly id = "bet9ja" as const;
  readonly name = "Bet9ja NG";
  readonly live = true;

  async health(budget: RequestBudget): Promise<BookmakerHealth> {
    const cached = await cacheGetJson<BookmakerHealth>("health/bet9ja");
    if (cached) return { ...cached, cached: true };

    const { res } = await upstreamFetch(
      `${BET9JA_BASE}/GetSports?DISP=0&_t=${Date.now()}`,
      BET9JA_HEADERS,
      budget
    );

    if (!res || res.status === 403) {
      const payload: BookmakerHealth = {
        bookmaker: this.id,
        reachable: false,
        wafBlocked: true,
        fixtureCount: 0,
        upstreamStatus: res?.status || 403,
        error: "Bet9ja Akamai/Cloudflare WAF blocked Cloudflare Worker edge IP (HTTP 403)",
        timestamp: new Date().toISOString(),
      };
      await cachePutJson("health/bet9ja", payload, 30);
      return payload;
    }

    const json = await safeJson(res);
    if (res.ok && !json?.__nonJson && json?.D) {
      const sports = Array.isArray(json.D) ? json.D : Object.values(json.D || {});
      const payload: BookmakerHealth = {
        bookmaker: this.id,
        reachable: true,
        wafBlocked: false,
        fixtureCount: sports.length,
        sportsCount: sports.length,
        upstreamStatus: res.status,
        timestamp: new Date().toISOString(),
      };
      await cachePutJson("health/bet9ja", payload, 30);
      return payload;
    }

    return {
      bookmaker: this.id,
      reachable: false,
      wafBlocked: res.status === 403 || Boolean(json?.__nonJson),
      fixtureCount: 0,
      upstreamStatus: res.status,
      error: json?.__nonJson ? "Non-JSON WAF response from Bet9ja" : "Bet9ja API unavailable",
      timestamp: new Date().toISOString(),
    };
  }

  async search(query: string, budget: RequestBudget): Promise<NormalizedFixture[]> {
    const clean = query.trim();
    if (!clean) return [];
    const { res } = await upstreamFetch(
      `${BET9JA_BASE}/SearchEvents?SEARCH=${encodeURIComponent(clean)}&_t=${Date.now()}`,
      BET9JA_HEADERS,
      budget
    );
    if (!res || !res.ok) return [];
    const json = await safeJson(res);
    if (json?.__nonJson || !json?.D) return [];
    const list: any[] = Array.isArray(json.D?.E) ? json.D.E : Array.isArray(json.D) ? json.D : [];
    return list.map(normalizeBet9jaEvent).filter((f) => Boolean(f.eventId));
  }

  async getMarkets(eventId: string, budget: RequestBudget): Promise<GroupedMarketsResponse> {
    const { res } = await upstreamFetch(
      `${BET9JA_BASE}/GetEvent?EVENTID=${encodeURIComponent(eventId)}&_t=${Date.now()}`,
      BET9JA_HEADERS,
      budget
    );
    if (!res || !res.ok) {
      return { bookmaker: this.id, eventId, totalOptions: 0, groups: {}, options: [] };
    }
    const json = await safeJson(res);
    if (json?.__nonJson || !json?.D) {
      return { bookmaker: this.id, eventId, totalOptions: 0, groups: {}, options: [] };
    }
    return { bookmaker: this.id, eventId, totalOptions: 0, groups: {}, options: [] };
  }

  async decodeCode(code: string, budget: RequestBudget): Promise<CanonicalSlip> {
    const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleanCode) throw new Error("Please enter a valid Bet9ja booking code.");

    const { res } = await upstreamFetch(
      `https://web.bet9ja.com/Controls/ControlsWS.asmx/LoadBookingNumber`,
      BET9JA_HEADERS,
      budget,
      { method: "POST", body: JSON.stringify({ bookingNumber: cleanCode }) }
    );
    if (!res || res.status === 403) {
      throw new Error(
        `Bet9ja NG blocked edge request (HTTP ${res?.status || 403} WAF). SportyBet NG and MSport NG remain fully operational.`
      );
    }
    const json = await safeJson(res);
    if (json?.__nonJson) {
      throw new Error(`Bet9ja NG returned non-JSON WAF response (HTTP ${res.status}).`);
    }

    const items: any[] = json?.d?.Events || json?.D?.Events || [];
    const legs: CanonicalLeg[] = items.map((ev, i) => {
      const fx = normalizeBet9jaEvent(ev);
      const odds = parseFloat(ev?.Odd || ev?.Odds) || 1.0;
      const pick = String(ev?.Sign || ev?.OutcomeName || "Selection");
      return {
        id: `b9j_${i + 1}`,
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
          marketId: String(ev?.MarketId || "0"),
          specifier: null,
          outcomeId: String(ev?.OutcomeId || "0"),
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
    if (health.wafBlocked || !health.reachable) {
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
          reason: `Bet9ja WAF blocked edge IP (HTTP ${health.upstreamStatus || 403}). Switch Target to SportyBet NG or MSport NG.`,
          availableOptions: [],
        })),
        upstreamStatus: health.upstreamStatus || 403,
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
      // Enforce kickoff ±2h tolerance when kickoffMs is known
      const filtered = cleg.kickoffMs
        ? cands.filter((c) => !c.kickoffMs || Math.abs(c.kickoffMs - cleg.kickoffMs!) <= 2 * 3600 * 1000)
        : cands;
      const best = findBestEvent(`${cleg.homeTeam} vs ${cleg.awayTeam}`, filtered.length ? filtered : cands, cleg.sportId);
      unresolved.push({
        id: cleg.id || crypto.randomUUID().slice(0, 8),
        raw: cleg.raw || cleg.matchName,
        type: best ? "unavailable_option" : "unmatched_team",
        fixture: best ? best.fixture : null,
        reason: best ? "Matched on Bet9ja — select exact market." : "Fixture not found on Bet9ja NG.",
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
