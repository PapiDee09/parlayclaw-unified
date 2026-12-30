// src/adapters/types.ts — Extensible BookmakerAdapter Interface

import { RequestBudget } from "../core/http";
import {
  BookmakerHealth,
  BookmakerId,
  BookResult,
  CanonicalLeg,
  CanonicalSlip,
  GroupedMarketsResponse,
  NormalizedFixture,
  ResolvedLeg,
} from "../core/schema";

export interface BookRequestInput {
  text?: string;
  sport?: string;
  legs?: CanonicalLeg[];
  overrides?: ResolvedLeg[];
}

export interface BookmakerAdapter {
  readonly id: BookmakerId;
  readonly name: string;
  readonly live: boolean;

  health(budget: RequestBudget): Promise<BookmakerHealth>;
  search(query: string, budget: RequestBudget): Promise<NormalizedFixture[]>;
  getMarkets(eventId: string, budget: RequestBudget): Promise<GroupedMarketsResponse>;
  decodeCode(code: string, budget: RequestBudget): Promise<CanonicalSlip>;
  book(input: BookRequestInput, budget: RequestBudget): Promise<BookResult>;
}
