// src/models/dee-bb.ts — Live DEE BB Basketball Statistical Projection Model
// Targets sr:sport:2 across all active global leagues (NBA, NCAA, EuroLeague, EuroCup, ABA Liga, CBA, NBL, Liga ACB, KBL, IBL, NBB)
// Pulls Basketball markets 219 (Winner incl. OT), 223 (Handicap/Spread), 225 (Game Total), 227 (Home Team Total), 228 (Away Team Total)

import { formatKickoff, generateSportyShareCode } from "../adapters/sportybet-ng";
import {
  cacheGetJson,
  cachePutJson,
  isMarketActive,
  isOutcomeActive,
  RequestBudget,
  safeJson,
  sleep,
  SPORTY_BASE,
  sportyFetch,
} from "../core/http";
import { CanonicalMarketType } from "../core/schema";
import { PredictionModel, PredictParams, PredictPick, PredictResult, PredictTierFilter } from "./types";

const DEE_BB_MARKETS = "219,223,225,227,228";

async function fetchBasketballCatalogue(budget: RequestBudget): Promise<{ events: any[]; leagueCount: number }> {
  const cacheKey = "dee_bb_cat/sr_sport_2";
  const cached = await cacheGetJson<{ events: any[]; leagueCount: number }>(cacheKey);
  if (cached && Array.isArray(cached.events) && cached.events.length > 0) {
    return cached;
  }

  const events: any[] = [];
  const seen = new Set<string>();
  const leagues = new Set<string>();

  for (let page = 1; page <= 2; page++) {
    if (page > 1) await sleep(350);
    const url = `${SPORTY_BASE}/factsCenter/pcUpcomingEvents?sportId=sr:sport:2&marketId=${DEE_BB_MARKETS}&pageSize=100&pageNum=${page}&option=1&timeline=48&_t=${Date.now()}`;
    let { res } = await sportyFetch(url, budget);
    let json = res?.ok ? await safeJson(res) : null;
    if (json?.bizCode === 19411) {
      await sleep(800);
      const retry = await sportyFetch(url.replace(/_t=\d+/, `_t=${Date.now()}`), budget);
      json = retry.res?.ok ? await safeJson(retry.res) : null;
    }
    if (json?.bizCode !== 10000) break;

    const tournaments: any[] = json?.data?.tournaments || [];
    let addedOnPage = 0;
    for (const t of tournaments) {
      const leagueName = String(t?.name || "Basketball");
      for (const ev of t?.events || []) {
        if (!ev?.eventId || seen.has(ev.eventId)) continue;
        seen.add(ev.eventId);
        leagues.add(leagueName);
        ev._league = leagueName;
        events.push(ev);
        addedOnPage++;
      }
    }
    if (addedOnPage < 50) break;
  }

  const result = { events, leagueCount: leagues.size };
  if (events.length > 0) await cachePutJson(cacheKey, result, 60);
  return result;
}

function marketTypeForBb(mid: string): CanonicalMarketType {
  if (mid === "219") return "WINNER";
  if (mid === "223") return "HANDICAP";
  if (mid === "225") return "TOTAL";
  if (mid === "227" || mid === "228") return "TEAM_TOTAL";
  return "CUSTOM";
}

function formatBbLabel(mid: string, mDesc: string, oDesc: string, spec: string | null): string {
  const cleanO = String(oDesc || "").trim();
  if (mid === "219") return `ML (incl. OT): ${cleanO}`;
  if (mid === "223") {
    const val = spec?.startsWith("hcp=") ? spec.slice(4) : "";
    return cleanO.includes("(") ? `Spread: ${cleanO}` : `Spread (${val}): ${cleanO}`;
  }
  if (mid === "225") return `Game Total: ${cleanO}`;
  if (mid === "227") return `Home Team Total: ${cleanO}`;
  if (mid === "228") return `Away Team Total: ${cleanO}`;
  return mDesc ? `${mDesc}: ${cleanO}` : cleanO;
}

export class DeeBbModel implements PredictionModel {
  readonly id = "dee-bb";
  readonly name = "DEE BB (Basketball Analytics)";
  readonly ready = true;

  async predict(params: PredictParams, budget: RequestBudget): Promise<PredictResult> {
    const maxLegs = Math.min(Math.max(parseInt(String(params?.maxLegs ?? 6), 10) || 6, 1), 15);
    const maxOdds = Math.min(Math.max(parseFloat(String(params?.maxOdds ?? 35)) || 35, 1.5), 300);
    const tierFilter: PredictTierFilter =
      params?.tier === "tier1" || params?.tier === "tier2" ? params.tier : "all";
    const autoBook = params?.autoBook !== false;

    const { events, leagueCount } = await fetchBasketballCatalogue(budget);
    const candidates: PredictPick[] = [];

    for (const ev of events) {
      if (ev.status !== undefined && Number(ev.status) !== 0 && Number(ev.status) !== 1) continue;

      const evId = String(ev.eventId);
      const homeTeam = String(ev.homeTeamName || "");
      const awayTeam = String(ev.awayTeamName || "");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = String(ev._league || ev?.sport?.category?.tournament?.name || "Basketball");
      const kickoff = formatKickoff(ev.estimateStartTime);

      for (const m of ev.markets || []) {
        const mid = String(m.id || "");
        if (!["219", "223", "225", "227", "228"].includes(mid)) continue;
        if (!isMarketActive(m)) continue;

        const activeOutcomes = (m.outcomes || []).filter(
          (o: any) => isOutcomeActive(o) && parseFloat(o.odds) >= 1.05
        );
        // Vig removal requires complete two-way market pricing
        if (activeOutcomes.length < 2) continue;

        const overround = activeOutcomes.reduce(
          (acc: number, x: any) => acc + 1 / parseFloat(x.odds),
          0
        );
        if (!Number.isFinite(overround) || overround <= 0) continue;

        const spec: string | null = m.specifier ? String(m.specifier) : null;
        const mLabel = String(m.desc || m.name || `Market ${mid}`);

        for (const o of activeOutcomes) {
          const odds = parseFloat(o.odds);
          if (!Number.isFinite(odds) || odds < 1.18 || odds > 2.40) continue;

          // True vig-removed fair probability
          const pFair = 1 / odds / overround;
          const evRatio = odds * pFair; // equals 1 / overround (vig efficiency)
          const oDesc = String(o.desc || "");
          const isPositiveSpread = mid === "223" && /\(\+\d/.test(oDesc);

          // Multi-Tier Basketball Qualification Rules
          let tier: "tier1" | "tier2" | null = null;
          let tierLabel = "";

          // Tier 1 (Safe / Core): + spreads, alt game totals, strong-favorite ML (odds 1.18-1.65, p_fair >= 0.62)
          if (
            odds >= 1.18 &&
            odds <= 1.65 &&
            pFair >= 0.62 &&
            (mid === "219" || mid === "225" || isPositiveSpread || mid === "223")
          ) {
            tier = "tier1";
            tierLabel = "Tier 1 Safe";
          }
          // Tier 2 (Value / Team Totals): Team Totals (227/228) & tight spreads/totals (odds 1.65-2.40, evRatio >= 0.94)
          else if (
            odds > 1.65 &&
            odds <= 2.40 &&
            evRatio >= 0.94 &&
            (mid === "227" || mid === "228" || mid === "223" || mid === "225")
          ) {
            tier = "tier2";
            tierLabel = "Tier 2 Value";
          }

          if (!tier) continue;
          if (tierFilter !== "all" && tier !== tierFilter) continue;

          const pickLabel = formatBbLabel(mid, mLabel, oDesc, spec);
          // Composite score = p_fair * evRatio (with slight preference for Team Totals in Tier 2)
          const ttBonus = tier === "tier2" && (mid === "227" || mid === "228") ? 1.02 : 1.0;
          const score = pFair * evRatio * ttBonus;

          candidates.push({
            id: `deebb_${evId}_${mid}_${o.id}`,
            raw: `${matchName} — ${pickLabel}`,
            sport: "basketball",
            sportId: "sr:sport:2",
            league,
            kickoff,
            kickoffMs: Number(ev.estimateStartTime) || undefined,
            homeTeam,
            awayTeam,
            matchName,
            marketType: marketTypeForBb(mid),
            sourceBookmaker: "sportybet_ng",
            sourceEventId: evId,
            status: "active",
            lockedSelection: {
              bookmaker: "sportybet_ng",
              eventId: evId,
              marketId: mid,
              marketName: mLabel,
              specifier: spec,
              outcomeId: String(o.id),
              pickLabel,
              odds: +odds.toFixed(2),
              isActive: true,
            },
            odds: +odds.toFixed(2),
            probability: +pFair.toFixed(4),
            fairProbability: +pFair.toFixed(4),
            evRatio: +evRatio.toFixed(4),
            tier,
            tierLabel,
            score: +score.toFixed(4),
            display: `[${tierLabel} · ${league}] ${matchName} — ${pickLabel} @ ${odds.toFixed(2)} (p_fair=${Math.round(pFair * 100)}%, EV=${evRatio.toFixed(2)})`,
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    // Enforce 1 pick max per eventId + maxOdds ceiling
    const picked: PredictPick[] = [];
    const usedEvents = new Set<string>();
    let runningOdds = 1;

    for (const c of candidates) {
      if (picked.length >= maxLegs) break;
      const evId = c.sourceEventId || c.id;
      if (usedEvents.has(evId)) continue;
      if (picked.length > 0 && runningOdds * c.odds > maxOdds) continue;
      if (picked.length === 0 && c.odds > maxOdds) continue;
      picked.push(c);
      usedEvents.add(evId);
      runningOdds *= c.odds;
    }

    if (!picked.length) {
      return {
        success: false,
        model: this.id,
        tierFilter,
        leaguesScanned: leagueCount,
        method: "DEE BB Vig-Removed Basketball Projection Engine (sr:sport:2 · Markets 219/223/225/227/228)",
        picks: [],
        totalOdds: 0,
        bookingCode: null,
        shareURL: null,
        message: `No qualifying DEE BB basketball picks matched tier="${tierFilter}" across ${leagueCount} live leagues right now.`,
      };
    }

    let bookingCode: string | null = null;
    let shareURL: string | null = null;
    if (autoBook) {
      const shareRes = await generateSportyShareCode(
        picked.map((p) => ({
          eventId: p.lockedSelection!.eventId,
          marketId: p.lockedSelection!.marketId,
          specifier: p.lockedSelection!.specifier,
          outcomeId: p.lockedSelection!.outcomeId,
        })),
        budget
      );
      bookingCode = shareRes.shareCode;
      shareURL = shareRes.shareUrl;
    }

    return {
      success: true,
      model: this.id,
      tierFilter,
      leaguesScanned: leagueCount,
      method: "DEE BB Vig-Removed Basketball Projection Engine (sr:sport:2 · Markets 219/223/225/227/228)",
      picks: picked,
      totalOdds: +runningOdds.toFixed(2),
      bookingCode,
      shareURL,
    };
  }
}
