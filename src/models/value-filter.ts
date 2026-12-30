// src/models/value-filter.ts — Universal Target-Odds Value Filter Engine (v4.4.0)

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
import { SR_SPORT_TO_ID } from "../core/parser";
import { classifyMarketCategory, isVirtualOrSrlEvent, solveTargetOdds } from "./combinator";
import {
  MarketCategory,
  PredictFixtureSummary,
  PredictionModel,
  PredictParams,
  PredictPick,
  PredictResult,
} from "./types";

const PREDICTION_SPORTS = [
  { key: "football", id: "sr:sport:1", name: "Football", markets: "1,10,18,29,11,14,16,19,20" },
  { key: "basketball", id: "sr:sport:2", name: "Basketball", markets: "219,225,223,227,228" },
  { key: "tennis", id: "sr:sport:5", name: "Tennis", markets: "186,187,188,189" },
  { key: "table_tennis", id: "sr:sport:20", name: "Table Tennis", markets: "186,238" },
];

function normalizeSportsFilter(sports?: string[] | "all"): Set<string> | null {
  if (!sports || sports === "all") return null;
  const list = Array.isArray(sports) ? sports : [String(sports)];
  const cleaned = list
    .map((s) => String(s || "").trim().toLowerCase().replace(/\s+/g, "_"))
    .filter((s) => s && s !== "all");
  return cleaned.length ? new Set(cleaned) : null;
}

function normalizeMarketsFilter(markets?: MarketCategory[] | "all"): Set<string> | null {
  if (!markets || markets === "all") return null;
  const list = Array.isArray(markets) ? markets : [String(markets)];
  const cleaned = list
    .map((m) => String(m || "").trim().toLowerCase())
    .filter((m) => m && m !== "all");
  return cleaned.length ? new Set(cleaned) : null;
}

async function fetchPredictionCatalogue(
  budget: RequestBudget,
  sportFilter: Set<string> | null
): Promise<any[]> {
  const all: any[] = [];
  let didNetwork = false;

  const activeSports = sportFilter
    ? PREDICTION_SPORTS.filter((s) => sportFilter.has(s.key))
    : PREDICTION_SPORTS;
  const sportsToFetch = activeSports.length ? activeSports : PREDICTION_SPORTS;

  for (const sport of sportsToFetch) {
    const cacheKey = `pred_cat/${encodeURIComponent(sport.id)}`;
    let list = await cacheGetJson<any[]>(cacheKey);
    if (!Array.isArray(list)) {
      if (didNetwork) await sleep(350);
      const url = `${SPORTY_BASE}/factsCenter/pcUpcomingEvents?sportId=${sport.id}&marketId=${sport.markets}&pageSize=60&pageNum=1&option=1&timeline=24&_t=${Date.now()}`;
      const { res } = await sportyFetch(url, budget);
      didNetwork = true;
      let json = res?.ok ? await safeJson(res) : null;
      if (json?.bizCode === 19411) {
        await sleep(800);
        const retry = await sportyFetch(url.replace(/_t=\d+/, `_t=${Date.now()}`), budget);
        json = retry.res?.ok ? await safeJson(retry.res) : null;
      }
      list = [];
      if (json?.bizCode === 10000) {
        for (const t of json?.data?.tournaments || []) {
          for (const ev of t?.events || []) {
            ev._sportName = sport.name;
            ev._sportId = sport.id;
            ev._league = t?.name || ev?.sport?.category?.tournament?.name || sport.name;
            list.push(ev);
          }
        }
      }
      if (list.length > 0) await cachePutJson(cacheKey, list, 60);
    }
    all.push(...list);
  }

  if (!all.length) {
    const { res } = await sportyFetch(
      `${SPORTY_BASE}/factsCenter/popularAndSportList?sportId=sr:sport:1&timeline=24&productId=3&_t=${Date.now()}`,
      budget
    );
    const fallback = res?.ok ? await safeJson(res) : null;
    if (fallback?.bizCode === 10000) {
      for (const t of fallback?.data?.tournaments || []) {
        for (const ev of t?.events || []) {
          ev._sportName = ev?.sport?.name || "Football";
          ev._sportId = ev?.sport?.id || "sr:sport:1";
          ev._league = t?.name || ev._sportName;
          all.push(ev);
        }
      }
    }
  }

  return all;
}

export class ValueFilterModel implements PredictionModel {
  readonly id = "value-filter";
  readonly name = "Value Filter (All-Sports)";
  readonly ready = true;

  async predict(params: PredictParams, budget: RequestBudget): Promise<PredictResult> {
    const targetOdds =
      params?.targetOdds !== undefined &&
      params?.targetOdds !== null &&
      Number.isFinite(Number(params.targetOdds)) &&
      Number(params.targetOdds) >= 1.15
        ? Number(params.targetOdds)
        : undefined;

    // Adaptive probability floor when user requests high targetOdds so pool can compose the target
    const defaultMinProb = targetOdds && targetOdds >= 8 ? 0.35 : targetOdds && targetOdds >= 3 ? 0.44 : 0.52;
    const minProb = Math.min(
      Math.max(parseFloat(String(params?.minProb ?? defaultMinProb)) || defaultMinProb, 0.2),
      0.95
    );
    const maxSingleOdds = targetOdds ? Math.min(Math.max(targetOdds * 1.15, 3.8), 6.5) : 3.8;

    const sportFilter = normalizeSportsFilter(params?.sports);
    const marketFilter = normalizeMarketsFilter(params?.markets);
    const includeVirtuals = Boolean(params?.includeVirtuals);
    const autoBook = params?.autoBook !== false;
    const targetBookmaker = params?.targetBookmaker || "sportybet_ng";

    const events = await fetchPredictionCatalogue(budget, sportFilter);
    const cands: PredictPick[] = [];
    const fixtures: PredictFixtureSummary[] = [];
    const seenFixtureIds = new Set<string>();

    for (const ev of events) {
      if (ev.status !== undefined && Number(ev.status) !== 0 && Number(ev.status) !== 1) continue;
      if (!includeVirtuals && isVirtualOrSrlEvent(ev)) continue;
      const sportId = String(ev._sportId || ev?.sport?.id || "sr:sport:1");
      const sport = SR_SPORT_TO_ID[sportId] || "football";
      if (sportFilter && !sportFilter.has(sport)) continue;

      const sportName = ev._sportName || ev?.sport?.name || "Sport";
      const homeTeam = String(ev.homeTeamName || "");
      const awayTeam = String(ev.awayTeamName || "");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = String(ev._league || ev?.sport?.category?.tournament?.name || sportName);
      const kickoff = formatKickoff(ev.estimateStartTime);
      const evId = String(ev.eventId || "");

      if (evId && !seenFixtureIds.has(evId)) {
        seenFixtureIds.add(evId);
        fixtures.push({ eventId: evId, matchName, homeTeam, awayTeam, league, sport, kickoff });
      }

      for (const m of ev.markets || []) {
        if (!isMarketActive(m)) continue;
        const mId = String(m.id || "");
        const mLabel = String(m.desc || m.name || "");
        const mCat = classifyMarketCategory(mId, mLabel);
        if (marketFilter && (mCat === "other" || !marketFilter.has(mCat))) continue;

        const activeOutcomes = (m.outcomes || []).filter(
          (o: any) => isOutcomeActive(o) && parseFloat(o.odds) >= 1.05
        );
        if (!activeOutcomes.length) continue;

        const overround =
          activeOutcomes.reduce((acc: number, x: any) => acc + 1 / parseFloat(x.odds), 0) || 1;

        for (const o of activeOutcomes) {
          const odds = parseFloat(o.odds) || 1;
          const rawProb = parseFloat(o.probability) || 0;
          const impliedProb = 1 / odds / overround;
          const prob = rawProb > 0 ? rawProb : impliedProb;

          if (prob >= minProb && odds >= 1.12 && odds <= maxSingleOdds) {
            const evRatio = odds * prob;
            if (evRatio < 0.85) continue;

            const pickLabel = mLabel ? `${mLabel}: ${o.desc}` : String(o.desc || "");
            const spec: string | null = m.specifier ? String(m.specifier) : null;
            const oId = String(o.id);

            cands.push({
              id: `pred_${evId}_${mId}_${oId}`,
              raw: `${matchName} — ${pickLabel}`,
              sport,
              sportId,
              league,
              kickoff,
              kickoffMs: Number(ev.estimateStartTime) || undefined,
              homeTeam,
              awayTeam,
              matchName,
              marketType: "CUSTOM",
              marketCategory: mCat === "other" ? undefined : mCat,
              sourceBookmaker: "sportybet_ng",
              sourceEventId: evId,
              status: "active",
              lockedSelection: {
                bookmaker: "sportybet_ng",
                eventId: evId,
                marketId: mId,
                marketName: mLabel,
                specifier: spec,
                outcomeId: oId,
                pickLabel,
                odds: +odds.toFixed(2),
                isActive: true,
              },
              odds: +odds.toFixed(2),
              probability: +prob.toFixed(4),
              fairProbability: +impliedProb.toFixed(4),
              evRatio: +evRatio.toFixed(4),
              score: +(prob * Math.min(evRatio, 1.12)).toFixed(4),
              display: `[${sportName}] ${matchName} — ${pickLabel} @ ${odds.toFixed(2)} (p=${Math.round(prob * 100)}%)`,
            });
          }
        }
      }
    }

    const solved = solveTargetOdds(cands, {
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
        method: "Target-Odds Value Combinator (Football, Basketball, Tennis, Table Tennis)",
        poolSize: cands.length,
        targetOdds,
        exactTargetMet: false,
        closestOdds: 0,
        reason: solved.reason || "No qualifying live picks matched your filters.",
        fixtures: fixtures.slice(0, 40),
        picks: [],
        totalOdds: 0,
        bookingCode: null,
        shareURL: null,
        message: solved.reason || "No qualifying picks right now. Try adjusting Target Odds or filters.",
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
      method: "Target-Odds Value Combinator (Football, Basketball, Tennis, Table Tennis)",
      poolSize: cands.length,
      targetOdds,
      exactTargetMet: solved.exactTargetMet,
      closestOdds: solved.closestOdds,
      reason: solved.reason,
      usedFallbackEvents: solved.usedFallbackEvents,
      fixtures: fixtures.slice(0, 40),
      picks: solved.picks,
      totalOdds: solved.totalOdds,
      bookingCode,
      shareURL,
    };
  }
}
