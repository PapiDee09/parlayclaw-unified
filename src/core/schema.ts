// src/core/schema.ts — Shared Canonical Schema for Paste, Import, Edit, and Predict

export type BookmakerId = "sportybet_ng" | "msport" | "bet9ja" | "betking";

export type CanonicalMarketType =
  | "WINNER"
  | "1X2"
  | "DC"
  | "BTTS"
  | "DNB"
  | "TOTAL"
  | "TEAM_TOTAL"
  | "HANDICAP"
  | "COMBO"
  | "HT"
  | "SET"
  | "CUSTOM";

export interface LockedSelection {
  bookmaker: BookmakerId;
  eventId: string;
  marketId: string;
  marketName?: string;
  specifier: string | null;
  outcomeId: string;
  pickLabel: string;
  odds: number;
  isActive?: boolean;
}

export interface CanonicalLeg {
  id: string;
  raw: string;
  sport: string;
  sportId: string;
  league: string;
  kickoff: string;
  kickoffMs?: number;
  homeTeam: string;
  awayTeam: string;
  matchName: string;
  marketType: CanonicalMarketType;
  side?: string;
  line?: number;
  sourceBookmaker?: BookmakerId;
  sourceEventId?: string;
  status?: "active" | "suspended" | "unresolved";
  lockedSelection?: LockedSelection;
}

export interface CanonicalSlip {
  sourceBookmaker?: BookmakerId;
  sourceCode?: string;
  shareURL?: string;
  totalOdds: number;
  legs: CanonicalLeg[];
}

export interface AvailableOption {
  marketId: string;
  group: string;
  marketName: string;
  specifier: string | null;
  outcomeId: string;
  label: string;
  odds: number;
}

export interface NormalizedFixture {
  eventId: string;
  sport: string;
  sportId: string;
  league: string;
  kickoff: string;
  kickoffMs?: number;
  homeTeam: string;
  awayTeam: string;
  searchMarkets?: any[];
}

export interface ResolvedLeg {
  id: string;
  raw: string;
  eventId: string;
  sport: string;
  sportId: string;
  league: string;
  kickoff: string;
  homeTeam: string;
  awayTeam: string;
  matchName: string;
  marketId: string;
  marketName?: string;
  specifier: string | null;
  outcomeId: string;
  pickLabel: string;
  odds: number;
  probability?: number;
  score?: number;
}

export interface UnresolvedLeg {
  id: string;
  raw: string;
  type: "unmatched_team" | "unavailable_option";
  fixture: NormalizedFixture | null;
  reason: string;
  availableOptions: AvailableOption[];
  suggestions?: string[];
}

export interface BookResult {
  bookmaker: BookmakerId;
  bookingCode: string | null;
  shareURL: string | null;
  totalOdds: number;
  summary: {
    total: number;
    honored: number;
    unresolved: number;
  };
  honored: ResolvedLeg[];
  unresolved: UnresolvedLeg[];
  upstreamStatus?: number;
  upstreamMessage?: string;
}

export interface BookmakerHealth {
  bookmaker: BookmakerId;
  reachable: boolean;
  wafBlocked?: boolean;
  fixtureCount: number;
  sportsCount?: number;
  upstreamStatus?: number;
  cached?: boolean;
  error?: string;
  timestamp: string;
}

export interface GroupedMarketsResponse {
  bookmaker: BookmakerId;
  eventId: string;
  totalOptions: number;
  groups: Record<string, AvailableOption[]>;
  options: AvailableOption[];
}
