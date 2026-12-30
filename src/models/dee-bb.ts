// src/models/dee-bb.ts — Live DEE BB Basketball Statistical Projection Model (v4.4.0)
// Targets sr:sport:2 across all active global leagues (NBA, NCAA, EuroLeague, EuroCup, ABA Liga, CBA, NBL, Liga ACB, KBL, IBL, NBB)
// Feeds directly into the Target-Odds Combinator with vig-removed p_fair, multi-tier qualification, and zero-repeat freshness.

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
import { classifyMarketCategory, isVirtualOrSrlEvent, solveTargetOdds } from "./combinator";
import {
  MarketCategory,
  PredictFixtureSummary,
  PredictionModel,
  PredictParams,
  PredictPick,
  PredictResult,
  PredictTierFilter,
} from "./types";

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
    const { res } = await sportyFetch(url, budget);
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

function normalizeMarketsFilter(markets?: MarketCategory[] | "all"): Set<string> | null {
  if (!markets || markets === "all") return null;
  const list = Array.isArray(markets) ? markets : [String(markets)];
  const cleaned = list
    .map((m) => String(m || "").trim().toLowerCase())
    .filter((m) => m && m !== "all");
  return cleaned.length ? new Set(cleaned) : null;
}

export class DeeBbModel implements PredictionModel {
  readonly id = "dee-bb";
  readonly name = "DEE BB (Basketball Analytics)";
  readonly ready = true;

  async predict(params: PredictParams, budget: RequestBudget): Promise<PredictResult> {
    const targetOdds =
      params?.targetOdds !== undefined &&
      params?.targetOdds !== null &&
      Number.isFinite(Number(params.targetOdds)) &&
      Number(params.targetOdds) >= 1.15
        ? Number(params.targetOdds)
        : undefined;

    const tierFilter: PredictTierFilter =
      params?.tier === "tier1" || params?.tier === "tier2" ? params.tier : "all";
    const marketFilter = normalizeMarketsFilter(params?.markets);
    const includeVirtuals = Boolean(params?.includeVirtuals);
    const autoBook = params?.autoBook !== false;
    const targetBookmaker = params?.targetBookmaker || "sportybet_ng";

    const { events, leagueCount } = await fetchBasketballCatalogue(budget);
    const fixtures: PredictFixtureSummary[] = [];
    const candidates: PredictPick[] = [];

    for (const ev of events) {
      if (ev.status !== undefined && Number(ev.status) !== 0 && Number(ev.status) !== 1) continue;
      if (!includeVirtuals && isVirtualOrSrlEvent(ev)) continue;

      const evId = String(ev.eventId);
      const homeTeam = String(ev.homeTeamName || "");
      const awayTeam = String(ev.awayTeamName || "");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = String(ev._league || ev?.sport?.category?.tournament?.name || "Basketball");
      const kickoff = formatKickoff(ev.estimateStartTime);

      fixtures.push({
        eventId: evId,
        matchName,
        homeTeam,
        awayTeam,
        league,
        sport: "basketball",
        kickoff,
      });

      for (const m of ev.markets || []) {
        const mid = String(m.id || "");
        if (!["219", "223", "225", "227", "228"].includes(mid)) continue;
        if (!isMarketActive(m)) continue;

        const mLabel = String(m.desc || m.name || `Market ${mid}`);
        const mCat = classifyMarketCategory(mid, mLabel);
        if (marketFilter && (mCat === "other" || !marketFilter.has(mCat))) continue;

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

        for (const o of activeOutcomes) {
          const odds = parseFloat(o.odds);
          if (!Number.isFinite(odds) || odds < 1.15 || odds > 2.65) continue;

          // True vig-removed fair probability
          const pFair = 1 / odds / overround;
          const evRatio = odds * pFair;
          const oDesc = String(o.desc || "");
          const isPositiveSpread = mid === "223" && /\(\+\d/.test(oDesc);

          let tier: "tier1" | "tier2" | null = null;
          let tierLabel = "";

          // Tier 1 (Safe / Core): + spreads, alt game totals, strong-favorite ML (odds 1.15-1.65, p_fair >= 0.60)
          if (
            odds >= 1.15 &&
            odds <= 1.65 &&
            pFair >= 0.60 &&
            (mid === "219" || mid === "225" || isPositiveSpread || mid === "223")
          ) {
            tier = "tier1";
            tierLabel = "Tier 1 Safe";
          }
          // Tier 2 (Value / Team Totals): Team Totals (227/228) & value spreads/totals (odds 1.65-2.65, evRatio >= 0.93)
          else if (
            odds > 1.65 &&
            odds <= 2.65 &&
            evRatio >= 0.93 &&
            (mid === "227" || mid === "228" || mid === "223" || mid === "225" || mid === "219")
          ) {
            tier = "tier2";
            tierLabel = "Tier 2 Value";
          }

          if (!tier) continue;
          if (tierFilter !== "all" && tier !== tierFilter) continue;

          const pickLabel = formatBbLabel(mid, mLabel, oDesc, spec);
          const ttBonus = tier === "tier2" && (mid === "227" || mid === "228") ? 1.03 : 1.0;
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
            marketCategory: mCat === "other" ? undefined : mCat,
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

    const solved = solveTargetOdds(candidates, {
      targetOdds,
      maxLegs: params?.maxLegs,
      maxOdds: params?.maxOdds,
      excludeEventIds: params?.excludeEventIds,
      nonce: params?.nonce,
    });

    if (!solved.picks.length) {
      return {
        success: false,
        model: this.id,
        targetBookmaker,
        tierFilter,
        leaguesScanned: leagueCount,
        poolSize: candidates.length,
        targetOdds,
        exactTargetMet: false,
        closestOdds: 0,
        reason: solved.reason,
        method: "DEE BB Vig-Removed Target-Odds Engine (sr:sport:2 · Markets 219/223/225/227/228)",
        fixtures,
        picks: [],
        totalOdds: 0,
        bookingCode: null,
        shareURL: null,
        message:
          solved.reason ||
          `No qualifying DEE BB basketball picks matched tier="${tierFilter}" across ${leagueCount} live leagues right now.`,
      };
    }

    let bookingCode: string | null = null;
    let shareURL: string | null = null;
    if (autoBook && targetBookmaker === "sportybet_ng") {
      const shareRes = await generateSportyShareCode(
        solved.picks.map((p) => ({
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
      targetBookmaker,
      tierFilter,
      leaguesScanned: leagueCount,
      poolSize: candidates.length,
      targetOdds,
      exactTargetMet: solved.exactTargetMet,
      closestOdds: solved.closestOdds,
      reason: solved.reason,
      usedFallbackEvents: solved.usedFallbackEvents,
      method: "DEE BB Vig-Removed Target-Odds Engine (sr:sport:2 · Markets 219/223/225/227/228)",
      fixtures,
      picks: solved.picks,
      totalOdds: solved.totalOdds,
      bookingCode,
      shareURL,
    };
  }
}
