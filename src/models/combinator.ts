// src/models/combinator.ts — Exact Target-Odds Combinator & Zero-Repeat Stochastic Sampler (v4.4.1)

import { MarketCategory, PredictPick } from "./types";

const VIRTUAL_SRL_RE =
  /\bsrl\b|\(srl\)|simulated reality|virtual|e-?football|e-?basketball|esports|cyber/i;

export function isVirtualOrSrlEvent(ev: any): boolean {
  if (!ev || typeof ev !== "object") return false;
  const fields = [
    ev.homeTeamName,
    ev.awayTeamName,
    ev.homeTeam,
    ev.awayTeam,
    ev.matchName,
    ev._league,
    ev.league,
    ev.tournamentName,
    ev?.sport?.category?.tournament?.name,
    ev._category,
    ev.categoryName,
    ev?.sport?.category?.name,
  ];
  for (const val of fields) {
    if (typeof val === "string" && val && VIRTUAL_SRL_RE.test(val)) {
      return true;
    }
  }
  return false;
}

export function classifyMarketCategory(
  marketId: string,
  marketName = ""
): MarketCategory | "other" {
  const id = String(marketId || "");
  const name = String(marketName || "").toLowerCase();

  if (id === "1" || id === "186" || id === "219") return "ml";
  if (id === "10") return "dc";
  if (id === "29") return "gg_ng";
  if (id === "14" || id === "16" || id === "187" || id === "223" || id === "237") return "spread";
  if (id === "18" || id === "189" || id === "225" || id === "238") return "totals";
  if (id === "19" || id === "20" || id === "227" || id === "228") return "team_totals";

  if (/team total|home total|away total/.test(name)) return "team_totals";
  if (/double chance/.test(name)) return "dc";
  if (/both teams|gg\/ng|btts/.test(name)) return "gg_ng";
  if (/handicap|spread/.test(name)) return "spread";
  if (/total|over\/under/.test(name)) return "totals";
  if (/winner|1x2|moneyline/.test(name)) return "ml";
  return "other";
}

function hashSeed(input: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CombinatorOptions {
  targetOdds?: number;
  maxLegs?: number;
  maxOdds?: number;
  excludeEventIds?: string[];
  nonce?: string | number;
}

export interface CombinatorOutput {
  picks: PredictPick[];
  totalOdds: number;
  exactTargetMet: boolean;
  closestOdds: number;
  reason?: string;
  usedFallbackEvents: boolean;
}

function eventIdOf(p: PredictPick): string {
  return String(p.sourceEventId || p.lockedSelection?.eventId || p.id);
}

function pickWeightedIndex(weights: number[], rng: () => number): number {
  let total = 0;
  for (const w of weights) total += Math.max(w, 0.0001);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(weights[i], 0.0001);
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

function runTargetSearchOnPool(
  pool: PredictPick[],
  targetOdds: number,
  maxLegs: number,
  rng: () => number
): { picks: PredictPick[]; totalOdds: number; hit: boolean } {
  if (!pool.length) return { picks: [], totalOdds: 0, hit: false };

  const low = targetOdds * 0.90;
  const high = targetOdds * 1.15;

  // Group candidates by eventId; keep top diverse odds per event
  const byEvent = new Map<string, PredictPick[]>();
  for (const p of pool) {
    const evId = eventIdOf(p);
    let arr = byEvent.get(evId);
    if (!arr) {
      arr = [];
      byEvent.set(evId, arr);
    }
    arr.push(p);
  }
  for (const arr of byEvent.values()) {
    arr.sort((a, b) => b.score - a.score);
  }

  const eventEntries = Array.from(byEvent.entries());
  const numEvents = eventEntries.length;
  const effectiveMaxLegs = Math.min(maxLegs, numEvents);

  // Fast single-leg check if targetOdds is low (e.g. 1.2 - 3.0)
  const validSlips: Array<{ picks: PredictPick[]; prod: number; quality: number }> = [];
  let bestClosest: { picks: PredictPick[]; prod: number; dist: number } | null = null;

  const recordCandidate = (picks: PredictPick[], prod: number) => {
    if (!picks.length) return;
    const dist = Math.abs(Math.log(prod / targetOdds));
    if (!bestClosest || dist < bestClosest.dist) {
      bestClosest = { picks: [...picks], prod, dist };
    }
    if (prod >= low && prod <= high) {
      const avgScore = picks.reduce((s, p) => s + p.score, 0) / picks.length;
      const quality = avgScore * (1 - 0.35 * dist) + rng() * 0.08;
      validSlips.push({ picks: [...picks], prod, quality });
    }
  };

  // Single-leg candidates
  for (const [, opts] of eventEntries) {
    for (const o of opts) {
      if (o.odds >= low && o.odds <= high) {
        recordCandidate([o], o.odds);
      }
    }
  }

  // Randomized guided beam / Monte-Carlo search (240 trials)
  const TRIALS = 240;
  for (let t = 0; t < TRIALS; t++) {
    // Perturb event order with score-weighted randomness
    const order = eventEntries
      .map(([evId, opts]) => ({
        evId,
        opts,
        key: (opts[0]?.score || 0.5) * (0.4 + 1.2 * rng()),
      }))
      .sort((a, b) => b.key - a.key);

    const chosen: PredictPick[] = [];
    const usedEvents = new Set<string>();
    let prod = 1;

    // Choose a desired leg-count bias for this trial so we explore diverse slip lengths
    const desiredLegs = Math.min(
      effectiveMaxLegs,
      Math.max(
        1,
        Math.round(Math.log(targetOdds) / Math.log(1.22 + rng() * 0.55))
      )
    );

    for (let step = 0; step < effectiveMaxLegs; step++) {
      if (prod >= low && prod <= high && (chosen.length >= 2 || targetOdds <= 2.2)) {
        break;
      }
      const remainingRatio = targetOdds / prod;
      const legsLeft = Math.max(1, desiredLegs - chosen.length);
      const idealStepOdds =
        legsLeft === 1
          ? remainingRatio
          : Math.pow(Math.max(remainingRatio, 1.05), 1 / legsLeft);

      // Score top candidate options across unused events
      const stepCands: Array<{ evId: string; pick: PredictPick; weight: number }> = [];
      let scanned = 0;

      for (const entry of order) {
        if (usedEvents.has(entry.evId)) continue;
        scanned++;
        if (scanned > 45 && stepCands.length >= 12) break;

        for (const opt of entry.opts.slice(0, 6)) {
          const nextProd = prod * opt.odds;
          // Avoid blowing way past high unless we have 0 legs so far
          if (chosen.length > 0 && nextProd > high * 1.02) continue;

          // If this pick lands us right inside [low, high], give it strong weight
          const inBand = nextProd >= low && nextProd <= high;
          const stepDist = Math.abs(Math.log(opt.odds / Math.max(idealStepOdds, 1.05)));
          const bandBonus = inBand ? 3.5 : 1.0;
          const weight = (opt.score + 0.1) * bandBonus / (0.18 + stepDist);
          stepCands.push({ evId: entry.evId, pick: opt, weight });
        }
      }

      if (!stepCands.length) break;

      stepCands.sort((a, b) => b.weight - a.weight);
      const topK = stepCands.slice(0, Math.min(8, stepCands.length));
      const idx = pickWeightedIndex(
        topK.map((x) => x.weight),
        rng
      );
      const sel = topK[idx];
      chosen.push(sel.pick);
      usedEvents.add(sel.evId);
      prod *= sel.pick.odds;
      recordCandidate(chosen, prod);

      if (prod >= low && prod <= high && rng() < 0.72) break;
    }

    // Also try greedy top-up if prod is still below low and we have unused events
    if (prod < low && chosen.length < effectiveMaxLegs) {
      for (const entry of order) {
        if (chosen.length >= effectiveMaxLegs) break;
        if (usedEvents.has(entry.evId)) continue;
        const needed = targetOdds / prod;
        let bestOpt: PredictPick | null = null;
        let bestErr = Infinity;
        for (const opt of entry.opts) {
          const np = prod * opt.odds;
          if (np > high) continue;
          const err = Math.abs(Math.log(opt.odds / Math.max(needed, 1.05)));
          if (err < bestErr) {
            bestErr = err;
            bestOpt = opt;
          }
        }
        if (bestOpt) {
          chosen.push(bestOpt);
          usedEvents.add(entry.evId);
          prod *= bestOpt.odds;
          recordCandidate(chosen, prod);
          if (prod >= low && prod <= high) break;
        }
      }
    }
  }

  // Phase B: Local 1-swap refinement on bestClosest if no exact hit yet
  if (!validSlips.length && bestClosest && bestClosest.picks.length > 0) {
    const base = bestClosest.picks;
    const baseUsed = new Set(base.map(eventIdOf));
    for (let i = 0; i < base.length; i++) {
      const withoutOdds = bestClosest.prod / base[i].odds;
      for (const [evId, opts] of eventEntries) {
        if (baseUsed.has(evId) && evId !== eventIdOf(base[i])) continue;
        for (const opt of opts) {
          const np = withoutOdds * opt.odds;
          if (np >= low && np <= high) {
            const swapped = [...base];
            swapped[i] = opt;
            recordCandidate(swapped, np);
          }
        }
      }
    }
  }

  if (validSlips.length > 0) {
    validSlips.sort((a, b) => b.quality - a.quality);
    // Pick stochastically among top 5 valid slips so repeated calls vary even further
    const topValid = validSlips.slice(0, Math.min(5, validSlips.length));
    const chosen = topValid[pickWeightedIndex(topValid.map((v) => v.quality), rng)];
    return {
      picks: chosen.picks,
      totalOdds: +chosen.prod.toFixed(2),
      hit: true,
    };
  }

  if (bestClosest) {
    return {
      picks: bestClosest.picks,
      totalOdds: +bestClosest.prod.toFixed(2),
      hit: false,
    };
  }

  return { picks: [], totalOdds: 0, hit: false };
}

function runStochasticTopN(
  pool: PredictPick[],
  maxLegs: number,
  maxOdds: number,
  rng: () => number
): { picks: PredictPick[]; totalOdds: number } {
  const byEvent = new Map<string, PredictPick[]>();
  for (const p of pool) {
    const evId = eventIdOf(p);
    let arr = byEvent.get(evId);
    if (!arr) {
      arr = [];
      byEvent.set(evId, arr);
    }
    arr.push(p);
  }
  for (const arr of byEvent.values()) {
    arr.sort((a, b) => b.score - a.score);
  }

  // Score-weighted stochastic order across events
  const eventList = Array.from(byEvent.entries())
    .map(([evId, opts]) => ({
      evId,
      opts,
      rank: (opts[0]?.score || 0.5) * (0.6 + 0.8 * rng()),
    }))
    .sort((a, b) => b.rank - a.rank);

  const picks: PredictPick[] = [];
  let prod = 1;

  for (const entry of eventList) {
    if (picks.length >= maxLegs) break;
    const topOpts = entry.opts.slice(0, Math.min(3, entry.opts.length));
    const opt = topOpts[pickWeightedIndex(topOpts.map((o) => o.score), rng)];
    if (picks.length > 0 && prod * opt.odds > maxOdds) continue;
    if (picks.length === 0 && opt.odds > maxOdds) continue;
    picks.push(opt);
    prod *= opt.odds;
  }

  return { picks, totalOdds: picks.length ? +prod.toFixed(2) : 0 };
}

export function solveTargetOdds(
  candidates: PredictPick[],
  opts: CombinatorOptions
): CombinatorOutput {
  const excludeSet = new Set(
    (opts.excludeEventIds || []).map((id) => String(id).trim()).filter(Boolean)
  );
  const seedStr = `${opts.nonce ?? ""}:${Date.now()}:${Math.random()}:${excludeSet.size}`;
  const rng = mulberry32(hashSeed(seedStr));

  const freshPool = candidates.filter((c) => !excludeSet.has(eventIdOf(c)));
  const hasTarget =
    opts.targetOdds !== undefined &&
    opts.targetOdds !== null &&
    Number.isFinite(Number(opts.targetOdds)) &&
    Number(opts.targetOdds) >= 1.15;

  const targetOdds = hasTarget ? Math.min(Math.max(Number(opts.targetOdds), 1.15), 500) : undefined;

  // Auto-size maxLegs when targetOdds is set and maxLegs was omitted
  const defaultAutoLegs = targetOdds
    ? Math.min(15, Math.max(3, Math.ceil(Math.log(targetOdds) / Math.log(1.25)) + 3))
    : 6;
  const maxLegs = Math.min(
    Math.max(parseInt(String(opts.maxLegs ?? defaultAutoLegs), 10) || defaultAutoLegs, 1),
    15
  );
  const maxOdds = Math.min(Math.max(Number(opts.maxOdds ?? 50) || 50, 1.5), 500);

  if (targetOdds !== undefined) {
    // Pass 1: Strictly fresh (unseen) events only
    const freshRes = runTargetSearchOnPool(freshPool, targetOdds, maxLegs, rng);
    if (freshRes.hit) {
      return {
        picks: freshRes.picks,
        totalOdds: freshRes.totalOdds,
        exactTargetMet: true,
        closestOdds: freshRes.totalOdds,
        usedFallbackEvents: false,
      };
    }

    // Pass 2: If fresh pool couldn't hit target, only fall back to full pool if fresh pool was exhausted/too small
    if (excludeSet.size > 0 && freshPool.length < candidates.length) {
      const fullRes = runTargetSearchOnPool(candidates, targetOdds, maxLegs, rng);
      if (fullRes.hit) {
        return {
          picks: fullRes.picks,
          totalOdds: fullRes.totalOdds,
          exactTargetMet: true,
          closestOdds: fullRes.totalOdds,
          usedFallbackEvents: true,
        };
      }
      // Return whichever got closer (prefer fresh if comparable)
      const useFull =
        fullRes.picks.length > 0 &&
        (!freshRes.picks.length ||
          Math.abs(Math.log(fullRes.totalOdds / targetOdds)) <
            Math.abs(Math.log((freshRes.totalOdds || 0.01) / targetOdds)) - 0.15);
      const best = useFull ? fullRes : freshRes;
      return {
        picks: best.picks,
        totalOdds: best.totalOdds,
        exactTargetMet: false,
        closestOdds: best.totalOdds,
        usedFallbackEvents: useFull,
        reason: `Live pool could not reach ${targetOdds.toFixed(2)}x within [${(targetOdds * 0.9).toFixed(2)}x, ${(targetOdds * 1.15).toFixed(2)}x] (max ${maxLegs} legs). Returning closest valid slip (${best.totalOdds.toFixed(2)}x).`,
      };
    }

    return {
      picks: freshRes.picks,
      totalOdds: freshRes.totalOdds,
      exactTargetMet: false,
      closestOdds: freshRes.totalOdds,
      usedFallbackEvents: false,
      reason: freshRes.picks.length
        ? `Live pool could not reach ${targetOdds.toFixed(2)}x within [${(targetOdds * 0.9).toFixed(2)}x, ${(targetOdds * 1.15).toFixed(2)}x] (max ${maxLegs} legs). Returning closest valid slip (${freshRes.totalOdds.toFixed(2)}x).`
        : `No qualifying live markets available to build a ${targetOdds.toFixed(2)}x slip.`,
    };
  }

  // Legacy / non-targetOdds mode: still enforce zero-repeat + stochastic sampling
  const primaryPool = freshPool.length > 0 ? freshPool : candidates;
  const usedFallbackEvents = freshPool.length === 0 && excludeSet.size > 0 && candidates.length > 0;
  const res = runStochasticTopN(primaryPool, maxLegs, maxOdds, rng);
  return {
    picks: res.picks,
    totalOdds: res.totalOdds,
    exactTargetMet: true,
    closestOdds: res.totalOdds,
    usedFallbackEvents,
  };
}
