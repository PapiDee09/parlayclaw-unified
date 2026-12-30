// src/models/types.ts — Pluggable PredictionModel Interface (v4.4.0 Target-Odds + Zero-Repeat)

import { RequestBudget } from "../core/http";
import { BookmakerId, CanonicalLeg } from "../core/schema";

export type PredictTierFilter = "all" | "tier1" | "tier2";
export type MarketCategory = "ml" | "spread" | "totals" | "team_totals" | "gg_ng" | "dc";

export interface PredictParams {
  targetOdds?: number;
  maxLegs?: number;
  minProb?: number;
  maxOdds?: number;
  sports?: string[] | "all";
  markets?: MarketCategory[] | "all";
  tier?: PredictTierFilter;
  excludeEventIds?: string[];
  nonce?: string | number;
  includeVirtuals?: boolean;
  targetBookmaker?: BookmakerId;
  autoBook?: boolean;
}

export interface PredictFixtureSummary {
  eventId: string;
  matchName: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  sport: string;
  kickoff: string;
}

export interface PredictPick extends CanonicalLeg {
  odds: number;
  probability: number;
  fairProbability?: number;
  evRatio?: number;
  tier?: "tier1" | "tier2";
  tierLabel?: string;
  marketCategory?: MarketCategory;
  score: number;
  display: string;
}

export interface PredictResult {
  success: boolean;
  model: string;
  method: string;
  targetBookmaker?: BookmakerId;
  tierFilter?: PredictTierFilter;
  leaguesScanned?: number;
  poolSize?: number;
  targetOdds?: number;
  exactTargetMet?: boolean;
  closestOdds?: number;
  reason?: string;
  usedFallbackEvents?: boolean;
  fixtures?: PredictFixtureSummary[];
  picks: PredictPick[];
  totalOdds: number;
  bookingCode: string | null;
  shareURL: string | null;
  message?: string;
}

export interface PredictionModel {
  readonly id: string;
  readonly name: string;
  readonly ready: boolean;
  predict(params: PredictParams, budget: RequestBudget): Promise<PredictResult>;
}
