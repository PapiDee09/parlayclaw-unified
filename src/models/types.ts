// src/models/types.ts — Pluggable PredictionModel Interface

import { RequestBudget } from "../core/http";
import { BookmakerId, CanonicalLeg } from "../core/schema";

export type PredictTierFilter = "all" | "tier1" | "tier2";

export interface PredictParams {
  maxLegs?: number;
  minProb?: number;
  maxOdds?: number;
  tier?: PredictTierFilter;
  targetBookmaker?: BookmakerId;
  autoBook?: boolean;
}

export interface PredictPick extends CanonicalLeg {
  odds: number;
  probability: number;
  fairProbability?: number;
  evRatio?: number;
  tier?: "tier1" | "tier2";
  tierLabel?: string;
  score: number;
  display: string;
}

export interface PredictResult {
  success: boolean;
  model: string;
  method: string;
  tierFilter?: PredictTierFilter;
  leaguesScanned?: number;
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
