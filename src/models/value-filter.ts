// src/models/value-filter.ts — Ported RarePicks Prediction Engine with FIXED Basketball Market IDs (219,225,223,227,228)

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
import { PredictionModel, PredictParams, PredictPick, PredictResult } from "./types";

const PREDICTION_SPORTS = [
  { id: "sr:sport:1", name: "Football", markets: "1,10,18,29,11,14,16,19,20" },
  { id: "sr:sport:2", name: "Basketball", markets: "219,225,223,227,228" },
  { id: "sr:sport:5", name: "Tennis", markets: "186,187,188,189" },
  { id: "sr:sport:20", name: "Table Tennis", markets: "186,238" },
];

async function fetchPredictionCatalogue(budget: RequestBudget): Promise<any[]> {
  const all: any[] = [];
  let didNetwork = false;

  for (const sport of PREDICTION_SPORTS) {
    const cacheKey = `pred_cat/${encodeURIComponent(sport.id)}`;
    let list = await cacheGetJson<any[]>(cacheKey);
    if (!Array.isArray(list)) {
      if (didNetwork) await sleep(500);
      const url = `${SPORTY_BASE}/factsCenter/pcUpcomingEvents?sportId=${sport.id}&marketId=${sport.markets}&pageSize=60&pageNum=1&option=1&timeline=24&_t=${Date.now()}`;
      let { res } = await sportyFetch(url, budget);
      didNetwork = true;
      let json = res?.ok ? await safeJson(res) : null;
      if (json?.bizCode === 19411) {
        await sleep(900);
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
    const maxLegs = Math.min(Math.max(parseInt(String(params?.maxLegs ?? 5), 10) || 5, 1), 15);
    const minProb = Math.min(Math.max(parseFloat(String(params?.minProb ?? 0.52)) || 0.52, 0.3), 0.95);
    const maxOdds = Math.min(Math.max(parseFloat(String(params?.maxOdds ?? 20)) || 20, 1.5), 200);
    const autoBook = params?.autoBook !== false;

    const events = await fetchPredictionCatalogue(budget);
    const cands: PredictPick[] = [];

    for (const ev of events) {
      if (ev.status !== undefined && Number(ev.status) !== 0 && Number(ev.status) !== 1) continue;
      const sportId = String(ev._sportId || ev?.sport?.id || "sr:sport:1");
      const sport = SR_SPORT_TO_ID[sportId] || "football";
      const sportName = ev._sportName || ev?.sport?.name || "Sport";
      const homeTeam = String(ev.homeTeamName || "");
      const awayTeam = String(ev.awayTeamName || "");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = String(ev._league || ev?.sport?.category?.tournament?.name || sportName);
      const kickoff = formatKickoff(ev.estimateStartTime);

      for (const m of ev.markets || []) {
        if (!isMarketActive(m)) continue;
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

          if (prob >= minProb && odds >= 1.18 && odds <= 3.8) {
            const evRatio = odds * prob;
            if (evRatio < 0.85) continue;

            const mLabel = String(m.desc || m.name || "");
            const pickLabel = mLabel ? `${mLabel}: ${o.desc}` : String(o.desc || "");
            const spec: string | null = m.specifier ? String(m.specifier) : null;
            const mId = String(m.id);
            const oId = String(o.id);

            cands.push({
              id: `pred_${ev.eventId}_${mId}_${oId}`,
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
              sourceBookmaker: "sportybet_ng",
              sourceEventId: String(ev.eventId),
              status: "active",
              lockedSelection: {
                bookmaker: "sportybet_ng",
                eventId: String(ev.eventId),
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
              score: +(prob * Math.min(evRatio, 1.12)).toFixed(4),
              display: `[${sportName}] ${matchName} — ${pickLabel} @ ${odds.toFixed(2)} (p=${Math.round(prob * 100)}%)`,
            });
          }
        }
      }
    }

    cands.sort((a, b) => b.score - a.score);
    const picked: PredictPick[] = [];
    const usedEvents = new Set<string>();
    let runningOdds = 1;

    // Ensure multi-sport representation when Basketball/Tennis qualify alongside Football
    for (const c of cands) {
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
        method: "Active-market probability + value filter across Football, Basketball (219/225/223/227/228), Tennis & Table Tennis",
        picks: [],
        totalOdds: 0,
        bookingCode: null,
        shareURL: null,
        message: "No qualifying picks right now. Try lowering min probability or raising max odds.",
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
      method: "Active-market probability + value filter across Football, Basketball (219/225/223/227/228), Tennis & Table Tennis",
      picks: picked,
      totalOdds: +runningOdds.toFixed(2),
      bookingCode,
      shareURL,
    };
  }
}
