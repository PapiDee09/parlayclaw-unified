// src/adapters/sportybet-ng.ts — Live SportyBet NG Adapter (Health, Search, Markets, DecodeCode, Two-Pass Book)

import {
  cacheGetJson,
  cachePutJson,
  isMarketActive,
  isOutcomeActive,
  RequestBudget,
  safeJson,
  SPORTY_BASE,
  sportyFetch,
} from "../core/http";
import {
  buildSearchQueries,
  diceSimilarity,
  findBestEvent,
  resolveTargetSide,
} from "../core/matcher";
import { ParsedLeg, parseRawSlip, resolveSportNameToSrId, SR_SPORT_TO_ID } from "../core/parser";
import {
  AvailableOption,
  BookmakerHealth,
  BookResult,
  CanonicalLeg,
  CanonicalMarketType,
  CanonicalSlip,
  GroupedMarketsResponse,
  NormalizedFixture,
  ResolvedLeg,
  UnresolvedLeg,
} from "../core/schema";
import { BookmakerAdapter, BookRequestInput } from "./types";

interface MarketIntent {
  marketIds: string[];
  kind:
    | "winner_home"
    | "winner_away"
    | "draw"
    | "dc"
    | "gg"
    | "ng"
    | "dnb_home"
    | "dnb_away"
    | "total_over"
    | "total_under"
    | "team_home_over"
    | "team_home_under"
    | "team_away_over"
    | "team_away_under"
    | "hcp_home"
    | "hcp_away"
    | "combo"
    | "ht_1x2"
    | "ht_ou"
    | "ht_gg"
    | "set1_winner";
  specifierType: "none" | "total" | "hcp" | "set1";
  lineValue?: number;
  outcomeId: string;
  outcomeDescPattern?: RegExp;
  isAwayHcp?: boolean;
  label: string;
}

export function formatKickoff(ts?: number): string {
  if (!ts) return "Upcoming";
  try {
    return new Date(ts).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  } catch {
    return "Upcoming";
  }
}

export function normalizeEvent(ev: any): NormalizedFixture {
  const srId = ev?.sport?.id || "sr:sport:1";
  const league =
    ev?.sport?.category?.tournament?.name ||
    ev?.sport?.name ||
    "Live Match";
  return {
    eventId: String(ev.eventId),
    sport: SR_SPORT_TO_ID[srId] || "football",
    sportId: srId,
    league,
    kickoff: formatKickoff(ev.estimateStartTime),
    kickoffMs: Number(ev.estimateStartTime) || undefined,
    homeTeam: String(ev.homeTeamName || ""),
    awayTeam: String(ev.awayTeamName || ""),
    searchMarkets: Array.isArray(ev.markets) ? ev.markets : [],
  };
}

function classifyMarketGroup(m: any): string | null {
  const mid = String(m.id);
  if (["225", "18", "189", "238"].includes(mid)) return "Game Totals";
  if (["227", "228", "19", "20"].includes(mid)) return "Team Totals";
  if (["187", "188", "223", "16", "14", "237"].includes(mid)) return "Spread";
  if (["186", "219", "406", "202"].includes(mid)) return "ML";
  if (["1", "10", "29", "11", "35", "37", "546", "547", "60", "68", "75"].includes(mid)) {
    return "1X2/DC/GG";
  }
  const desc = String(m.desc || m.name || "").toLowerCase();
  if (/quarter|period|inning/.test(desc)) return null;
  if (/1st\s*set.*winner/.test(desc)) return "ML";
  if (/home.*(o\/u|over\/under|total)/.test(desc) || /away.*(o\/u|over\/under|total)/.test(desc)) {
    return "Team Totals";
  }
  if (/over\/under|total/.test(desc)) return "Game Totals";
  if (/handicap|spread/.test(desc)) return "Spread";
  if (/1x2|double chance|gg\/ng|both teams|draw no bet/.test(desc)) return "1X2/DC/GG";
  if (/^(winner|match winner|moneyline|to win)/i.test(desc)) return "ML";
  return null;
}

function formatOutcomeLabel(mid: string, rawDesc: string, spec: string | null): string {
  let label = String(rawDesc || "").trim();
  if (mid === "227" || mid === "19") label = `Home ${label}`;
  else if (mid === "228" || mid === "20") label = `Away ${label}`;
  else if (mid === "202") label = `1st Set: ${label}`;
  else if (mid === "29") label = /^yes/i.test(label) ? "GG (BTTS Yes)" : "NG (BTTS No)";
  else if (mid === "10") label = `DC: ${label}`;
  else if (mid === "11") label = `${label} DNB`;
  else if (mid === "60") label = `HT: ${label}`;
  else if (mid === "68") label = `HT ${label}`;
  else if (spec && /^hcp=/.test(spec) && !/[+-]\d/.test(label)) {
    const val = spec.slice(4);
    label = `${label} (${val})`;
  }
  return label;
}

function inferCanonicalMarketType(marketId: string, desc: string): CanonicalMarketType {
  const mid = String(marketId);
  const d = (desc || "").toLowerCase();
  if (["186", "219", "406"].includes(mid)) return "WINNER";
  if (mid === "1") return "1X2";
  if (mid === "10") return "DC";
  if (mid === "29") return "BTTS";
  if (mid === "11") return "DNB";
  if (["18", "225", "189", "238"].includes(mid)) return "TOTAL";
  if (["19", "20", "227", "228"].includes(mid)) return "TEAM_TOTAL";
  if (["14", "16", "187", "188", "223", "237"].includes(mid)) return "HANDICAP";
  if (["35", "37", "546", "547"].includes(mid)) return "COMBO";
  if (["60", "68", "75"].includes(mid)) return "HT";
  if (mid === "202") return "SET";
  if (/handicap|spread/.test(d)) return "HANDICAP";
  if (/total|over\/under/.test(d)) return "TOTAL";
  if (/winner|moneyline/.test(d)) return "WINNER";
  return "CUSTOM";
}

function parseSpecifierNumber(specifier: string | null | undefined, key: "total" | "hcp"): number | null {
  if (!specifier || specifier.includes("|")) return null;
  const re = new RegExp(`^${key}=([+-]?\\d+(?:\\.\\d+)?)$`);
  const m = String(specifier).trim().match(re);
  return m ? parseFloat(m[1]) : null;
}

function resolveMarketIntent(
  leg: ParsedLeg,
  fixture: NormalizedFixture,
  matchedSide: "home" | "away"
): MarketIntent | null {
  const isBasket = fixture.sportId === "sr:sport:2" || fixture.sport === "basketball";
  const sport = fixture.sport;
  const s = (leg.optionRaw || "").toLowerCase().trim();

  if (leg.hcpTargetName && leg.hcpLine !== undefined) {
    const isHome = resolveTargetSide(leg.hcpTargetName, fixture) === "home";
    const lineVal = leg.hcpLine;
    let marketIds = ["223", "16", "14"];
    if (sport === "tennis") {
      marketIds = /\bset\b/i.test(s) ? ["188", "187", "16"] : ["187", "188", "16"];
    } else if (sport === "football" || sport === "ice_hockey") {
      marketIds = ["16", "14", "223"];
    } else if (sport === "volleyball" || sport === "table_tennis") {
      marketIds = ["237", "187", "16"];
    }
    const signStr = lineVal > 0 ? `+${lineVal}` : `${lineVal}`;
    return {
      marketIds,
      kind: isHome ? "hcp_home" : "hcp_away",
      specifierType: "hcp",
      lineValue: lineVal,
      outcomeId: isHome ? "1714" : "1715",
      isAwayHcp: !isHome,
      label: `${isHome ? fixture.homeTeam : fixture.awayTeam} (${signStr})`,
    };
  }

  if (leg.winnerTargetName) {
    const side = resolveTargetSide(leg.winnerTargetName, fixture);
    const isHome = side === "home";
    return {
      marketIds: ["186", "219", "1", "406"],
      kind: isHome ? "winner_home" : "winner_away",
      specifierType: "none",
      outcomeId: isHome ? "4" : "5",
      label: isHome ? `${fixture.homeTeam} Win` : `${fixture.awayTeam} Win`,
    };
  }

  if (leg.isTeamTotal && leg.ttLine) {
    let isHome = leg.hcpTargetName
      ? resolveTargetSide(leg.hcpTargetName, fixture) === "home"
      : matchedSide === "home";
    if (/\baway\b/i.test(s)) isHome = false;
    else if (/\bhome\b/i.test(s)) isHome = true;

    const isOver = leg.ttDirection === "over";
    const lineVal = parseFloat(leg.ttLine);
    const marketIds = isBasket
      ? isHome ? ["227", "19"] : ["228", "20"]
      : sport === "football"
        ? isHome ? ["19", "227"] : ["20", "228"]
        : isHome ? ["227", "19"] : ["228", "20"];

    return {
      marketIds,
      kind: isHome
        ? isOver ? "team_home_over" : "team_home_under"
        : isOver ? "team_away_over" : "team_away_under",
      specifierType: "total",
      lineValue: lineVal,
      outcomeId: isOver ? "12" : "13",
      label: `${isHome ? "Home" : "Away"} ${isOver ? "Over" : "Under"} ${leg.ttLine}`,
    };
  }

  if (!s) return null;
  const isSingle = !/\s+(?:vs\.?|v\.?|-)\s+/i.test(leg.teamQuery);

  const combo1x2Ou = s.match(/^(1|2|x|home|away|draw)\s*(?:&|\+|and)\s*(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/);
  if (combo1x2Ou) {
    const sideTok = combo1x2Ou[1];
    const isOver = combo1x2Ou[2].startsWith("o");
    const sideWord = sideTok === "1" || sideTok === "home" ? "home" : sideTok === "2" || sideTok === "away" ? "away" : "draw";
    return {
      marketIds: ["37"],
      kind: "combo",
      specifierType: "total",
      lineValue: parseFloat(combo1x2Ou[3]),
      outcomeId: "",
      outcomeDescPattern: new RegExp(`^${sideWord}.*${isOver ? "over" : "under"}`, "i"),
      label: `${sideWord.toUpperCase()} & ${isOver ? "Over" : "Under"} ${combo1x2Ou[3]}`,
    };
  }

  const combo1x2Gg = s.match(/^(1|2|x|home|away|draw)\s*(?:&|\+|and)\s*(gg|ng|btts\s*yes|btts\s*no|btts)$/);
  if (combo1x2Gg) {
    const sideTok = combo1x2Gg[1];
    const isYes = /^(gg|btts|btts\s*yes)$/.test(combo1x2Gg[2]);
    const sideWord = sideTok === "1" || sideTok === "home" ? "home" : sideTok === "2" || sideTok === "away" ? "away" : "draw";
    return {
      marketIds: ["35"],
      kind: "combo",
      specifierType: "none",
      outcomeId: "",
      outcomeDescPattern: new RegExp(`^${sideWord}.*${isYes ? "(yes|gg)" : "(no|ng)"}`, "i"),
      label: `${sideWord.toUpperCase()} & ${isYes ? "GG" : "NG"}`,
    };
  }

  const comboDcOu = s.match(/^(1x|12|x2)\s*(?:&|\+|and)\s*(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/);
  if (comboDcOu) {
    const dc = comboDcOu[1];
    const isOver = comboDcOu[2].startsWith("o");
    const dcPat = dc === "1x" ? "(1x|home\\s*or\\s*draw)" : dc === "12" ? "(12|home\\s*or\\s*away)" : "(x2|draw\\s*or\\s*away)";
    return {
      marketIds: ["546"],
      kind: "combo",
      specifierType: "total",
      lineValue: parseFloat(comboDcOu[3]),
      outcomeId: "",
      outcomeDescPattern: new RegExp(`${dcPat}.*${isOver ? "over" : "under"}`, "i"),
      label: `${dc.toUpperCase()} & ${isOver ? "Over" : "Under"} ${comboDcOu[3]}`,
    };
  }

  const comboDcGg = s.match(/^(1x|12|x2)\s*(?:&|\+|and)\s*(gg|ng|btts\s*yes|btts\s*no|btts)$/);
  if (comboDcGg) {
    const dc = comboDcGg[1];
    const isYes = /^(gg|btts|btts\s*yes)$/.test(comboDcGg[2]);
    const dcPat = dc === "1x" ? "(1x|home\\s*or\\s*draw)" : dc === "12" ? "(12|home\\s*or\\s*away)" : "(x2|draw\\s*or\\s*away)";
    return {
      marketIds: ["547"],
      kind: "combo",
      specifierType: "none",
      outcomeId: "",
      outcomeDescPattern: new RegExp(`${dcPat}.*${isYes ? "(yes|gg)" : "(no|ng)"}`, "i"),
      label: `${dc.toUpperCase()} & ${isYes ? "GG" : "NG"}`,
    };
  }

  const ht1x2 = s.match(/^(?:ht|1h|1st\s*half)\s*(1|x|2|home|draw|away)$/);
  if (ht1x2) {
    const v = ht1x2[1];
    const oid = v === "1" || v === "home" ? "1" : v === "x" || v === "draw" ? "2" : "3";
    return { marketIds: ["60"], kind: "ht_1x2", specifierType: "none", outcomeId: oid, label: `1st Half ${v.toUpperCase()}` };
  }

  const htOu = s.match(/^(?:ht|1h|1st\s*half)\s*(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/);
  if (htOu) {
    const isOver = htOu[1].startsWith("o");
    return {
      marketIds: ["68"],
      kind: "ht_ou",
      specifierType: "total",
      lineValue: parseFloat(htOu[2]),
      outcomeId: isOver ? "12" : "13",
      label: `1st Half ${isOver ? "Over" : "Under"} ${htOu[2]}`,
    };
  }

  if (/^(?:ht|1h|1st\s*half)\s*(gg|btts|btts\s*yes)$/.test(s)) {
    return { marketIds: ["75"], kind: "ht_gg", specifierType: "none", outcomeId: "74", label: "1st Half GG" };
  }

  const set1 = s.match(/^(?:1st\s*set|set\s*1)\s*(.+)$/);
  if (set1 && sport === "tennis") {
    const tok = set1[1].trim();
    const isHome = /^(1|home|home\s*win)$/.test(tok)
      ? true
      : /^(2|away|away\s*win)$/.test(tok)
        ? false
        : resolveTargetSide(tok, fixture) === "home";
    return {
      marketIds: ["202"],
      kind: "set1_winner",
      specifierType: "set1",
      outcomeId: isHome ? "4" : "5",
      label: `1st Set ${isHome ? fixture.homeTeam : fixture.awayTeam}`,
    };
  }

  if (
    /^(home|1|home win|h|ml 1|home ml)$/.test(s) ||
    (/^(win|to win|ml|moneyline)$/.test(s) && (!isSingle || matchedSide === "home"))
  ) {
    return { marketIds: ["186", "219", "1", "406"], kind: "winner_home", specifierType: "none", outcomeId: "4", label: "Home Win (1)" };
  }

  if (/^(draw|x|tie)$/.test(s)) {
    return { marketIds: ["1"], kind: "draw", specifierType: "none", outcomeId: "2", label: "Draw (X)" };
  }

  if (
    /^(away|2|away win|a|ml 2|away ml)$/.test(s) ||
    (/^(win|to win|ml|moneyline)$/.test(s) && isSingle && matchedSide === "away")
  ) {
    return { marketIds: ["186", "219", "1", "406"], kind: "winner_away", specifierType: "none", outcomeId: "5", label: "Away Win (2)" };
  }

  if (/^(?:dc\s*)?(1x|home or draw)$/.test(s)) return { marketIds: ["10"], kind: "dc", specifierType: "none", outcomeId: "9", label: "Double Chance (1X)" };
  if (/^(?:dc\s*)?(12|home or away)$/.test(s)) return { marketIds: ["10"], kind: "dc", specifierType: "none", outcomeId: "10", label: "Double Chance (12)" };
  if (/^(?:dc\s*)?(x2|draw or away)$/.test(s)) return { marketIds: ["10"], kind: "dc", specifierType: "none", outcomeId: "11", label: "Double Chance (X2)" };
  if (/^(gg|bts|btts|btts yes|both teams to score)$/.test(s)) return { marketIds: ["29"], kind: "gg", specifierType: "none", outcomeId: "74", label: "GG (BTTS Yes)" };
  if (/^(ng|btts no|no gg|no btts)$/.test(s)) return { marketIds: ["29"], kind: "ng", specifierType: "none", outcomeId: "76", label: "NG (BTTS No)" };
  if (/^(dnb 1|1 dnb|home dnb)$/.test(s) || (/^dnb$/.test(s) && (!isSingle || matchedSide === "home"))) {
    return { marketIds: ["11"], kind: "dnb_home", specifierType: "none", outcomeId: "4", label: "Home DNB" };
  }
  if (/^(dnb 2|2 dnb|away dnb)$/.test(s) || (/^dnb$/.test(s) && isSingle && matchedSide === "away")) {
    return { marketIds: ["11"], kind: "dnb_away", specifierType: "none", outcomeId: "5", label: "Away DNB" };
  }
  const namedDnb = s.match(/^(.+?)\s+dnb$/);
  if (namedDnb) {
    const isHome = resolveTargetSide(namedDnb[1], fixture) === "home";
    return { marketIds: ["11"], kind: isHome ? "dnb_home" : "dnb_away", specifierType: "none", outcomeId: isHome ? "4" : "5", label: `${isHome ? "Home" : "Away"} DNB` };
  }

  const ouMatch = s.match(/^(?:(?:total|match|games?|points?|goals?)\s+)?(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)(?:\s*(?:goals?|points?|games?|sets?))?$/);
  if (ouMatch) {
    const isOver = ouMatch[1].startsWith("o");
    const lineVal = parseFloat(ouMatch[2]);
    let marketIds = ["18"];
    if (isBasket || sport === "american_football" || sport === "baseball") marketIds = ["225", "18"];
    else if (sport === "tennis") marketIds = ["189", "18"];
    else if (sport === "table_tennis" || sport === "volleyball") marketIds = ["238", "18"];
    return {
      marketIds,
      kind: isOver ? "total_over" : "total_under",
      specifierType: "total",
      lineValue: lineVal,
      outcomeId: isOver ? "12" : "13",
      label: `${isOver ? "Over" : "Under"} ${ouMatch[2]}`,
    };
  }

  const spreadMatch = s.match(/^(?:(home|away)\s*)?(?:(?:game|set|asian)?\s*(?:hcp|ah|eh|handicap|spread)\s*)?\(?\s*([+-]\d+(?:\.\d+)?)\s*\)?$/);
  if (spreadMatch) {
    let isHome = true;
    if (spreadMatch[1] === "away") isHome = false;
    else if (spreadMatch[1] === "home") isHome = true;
    else if (isSingle && matchedSide === "away") isHome = false;

    const lineVal = parseFloat(spreadMatch[2]);
    let marketIds = ["223", "16", "14"];
    if (sport === "football" || sport === "ice_hockey") marketIds = ["16", "14", "223"];
    else if (sport === "tennis") marketIds = /\bset\b/i.test(s) ? ["188", "187", "16"] : ["187", "188", "16"];
    else if (sport === "volleyball" || sport === "table_tennis") marketIds = ["237", "187", "16"];
    return {
      marketIds,
      kind: isHome ? "hcp_home" : "hcp_away",
      specifierType: "hcp",
      lineValue: lineVal,
      outcomeId: isHome ? "1714" : "1715",
      isAwayHcp: !isHome,
      label: `${isHome ? "Home" : "Away"} ${spreadMatch[2]}`,
    };
  }

  return null;
}

function matchOutcomeDynamic(outcomes: any[], intent: MarketIntent, fixture: NormalizedFixture): any | null {
  const active = (outcomes || []).filter((o) => isOutcomeActive(o));

  if (intent.outcomeDescPattern) {
    const byPat = active.find((o) => intent.outcomeDescPattern!.test(String(o.desc || "")));
    if (byPat) return byPat;
  }

  if (intent.kind === "winner_home" || (intent.kind === "set1_winner" && intent.outcomeId === "4")) {
    return (
      active.find((o) => ["1", "4"].includes(String(o.id))) ||
      active.find((o) => /^(home|1)$/i.test(String(o.desc || "").trim())) ||
      active.find((o) => diceSimilarity(String(o.desc || ""), fixture.homeTeam) >= 0.75) ||
      null
    );
  }
  if (intent.kind === "winner_away" || (intent.kind === "set1_winner" && intent.outcomeId === "5")) {
    return (
      active.find((o) => ["3", "5"].includes(String(o.id))) ||
      active.find((o) => /^(away|2)$/i.test(String(o.desc || "").trim())) ||
      active.find((o) => diceSimilarity(String(o.desc || ""), fixture.awayTeam) >= 0.75) ||
      null
    );
  }

  if (intent.outcomeId) {
    const byId = active.find((o) => String(o.id) === intent.outcomeId);
    if (byId) return byId;
  }

  if (
    intent.kind === "total_over" ||
    intent.kind === "team_home_over" ||
    intent.kind === "team_away_over" ||
    (intent.kind === "ht_ou" && intent.outcomeId === "12")
  ) {
    return active.find((o) => /^over\b/i.test(String(o.desc || ""))) || null;
  }
  if (
    intent.kind === "total_under" ||
    intent.kind === "team_home_under" ||
    intent.kind === "team_away_under" ||
    (intent.kind === "ht_ou" && intent.outcomeId === "13")
  ) {
    return active.find((o) => /^under\b/i.test(String(o.desc || ""))) || null;
  }
  if (intent.kind === "dnb_home" || intent.kind === "hcp_home") {
    return active.find((o) => /^home\b/i.test(String(o.desc || ""))) || null;
  }
  if (intent.kind === "dnb_away" || intent.kind === "hcp_away") {
    return active.find((o) => /^away\b/i.test(String(o.desc || ""))) || null;
  }
  if (intent.kind === "draw") {
    return active.find((o) => /^draw\b/i.test(String(o.desc || ""))) || null;
  }
  if (intent.kind === "gg" || intent.kind === "ht_gg") {
    return active.find((o) => /^yes\b/i.test(String(o.desc || ""))) || null;
  }
  if (intent.kind === "ng") {
    return active.find((o) => /^no\b/i.test(String(o.desc || ""))) || null;
  }
  return null;
}

function findExactLiveMarket(rawMarkets: any[], intent: MarketIntent, fixture: NormalizedFixture) {
  const tryMarket = (m: any) => {
    if (!isMarketActive(m)) return null;
    const spec: string | null = m.specifier ? String(m.specifier) : null;
    if (intent.specifierType === "none") {
      if (spec) return null;
    } else if (intent.specifierType === "set1") {
      if (spec !== "setnr=1") return null;
    } else if (intent.specifierType === "total") {
      const v = parseSpecifierNumber(spec, "total");
      if (v === null || intent.lineValue === undefined || Math.abs(v - intent.lineValue) > 0.001) return null;
    } else if (intent.specifierType === "hcp") {
      const v = parseSpecifierNumber(spec, "hcp");
      if (v === null || intent.lineValue === undefined) return null;
      const exp = intent.isAwayHcp ? -intent.lineValue : intent.lineValue;
      if (Math.abs(v - exp) > 0.001) return null;
    }

    const outcome = matchOutcomeDynamic(m.outcomes || [], intent, fixture);
    if (!outcome) return null;
    const odds = parseFloat(outcome.odds);
    if (!Number.isFinite(odds) || odds <= 1.0) return null;

    return {
      marketId: String(m.id),
      marketName: String(m.name || m.desc || "Market"),
      specifier: spec,
      outcomeId: String(outcome.id),
      outcomeDesc: formatOutcomeLabel(String(m.id), String(outcome.desc || intent.label), spec),
      odds,
    };
  };

  for (const targetId of intent.marketIds) {
    for (const m of rawMarkets) {
      if (String(m.id) !== targetId) continue;
      const hit = tryMarket(m);
      if (hit) return hit;
    }
  }

  if (intent.kind === "winner_home" || intent.kind === "winner_away") {
    for (const m of rawMarkets) {
      const desc = String(m.desc || m.name || "").trim();
      if (/^(winner|match winner|moneyline|1x2|to win)/i.test(desc)) {
        const hit = tryMarket(m);
        if (hit) return hit;
      }
    }
  }
  if (intent.kind === "hcp_home" || intent.kind === "hcp_away") {
    for (const m of rawMarkets) {
      const desc = String(m.desc || m.name || "").trim();
      if (/handicap|spread/i.test(desc)) {
        const hit = tryMarket(m);
        if (hit) return hit;
      }
    }
  }

  return null;
}

export function groupActiveMarkets(rawMarkets: any[]): Record<string, AvailableOption[]> {
  const groups: Record<string, AvailableOption[]> = {
    "Game Totals": [],
    "Team Totals": [],
    Spread: [],
    ML: [],
    "1X2/DC/GG": [],
  };

  for (const m of rawMarkets || []) {
    if (!isMarketActive(m)) continue;
    const spec: string | null = m.specifier ? String(m.specifier) : null;
    if (spec && spec.includes("|")) continue;
    const group = classifyMarketGroup(m);
    if (!group || !groups[group]) continue;

    const mid = String(m.id);
    const marketName = String(m.name || m.desc || "Market");

    for (const o of m.outcomes || []) {
      if (!isOutcomeActive(o)) continue;
      const odds = parseFloat(o.odds);
      if (!Number.isFinite(odds) || odds <= 1.0) continue;

      groups[group].push({
        marketId: mid,
        group,
        marketName,
        specifier: spec,
        outcomeId: String(o.id),
        label: formatOutcomeLabel(mid, String(o.desc || ""), spec),
        odds,
      });
    }
  }

  const sortBal = (arr: AvailableOption[], max: number) =>
    arr.sort((a, b) => Math.abs(a.odds - 1.9) - Math.abs(b.odds - 1.9)).slice(0, max);

  groups["Game Totals"] = sortBal(groups["Game Totals"], 12);
  groups["Team Totals"] = sortBal(groups["Team Totals"], 10);
  groups.Spread = sortBal(groups.Spread, 12);
  groups.ML = groups.ML.slice(0, 8);
  groups["1X2/DC/GG"] = groups["1X2/DC/GG"].slice(0, 14);

  return groups;
}

function flattenBalancedOptions(groups: Record<string, AvailableOption[]>, maxTotal = 24): AvailableOption[] {
  return [
    ...(groups.Spread || []).slice(0, 6),
    ...(groups["Game Totals"] || []).slice(0, 6),
    ...(groups["Team Totals"] || []).slice(0, 4),
    ...(groups.ML || []).slice(0, 4),
    ...(groups["1X2/DC/GG"] || []).slice(0, 6),
  ].slice(0, maxTotal);
}

export async function fetchUpcomingBySport(
  sportId: string,
  budget: RequestBudget,
  upcomingCache: Map<string, NormalizedFixture[]>
): Promise<NormalizedFixture[]> {
  if (upcomingCache.has(sportId)) return upcomingCache.get(sportId)!;
  const cacheKey = `upcoming/${encodeURIComponent(sportId)}`;
  const cached = await cacheGetJson<NormalizedFixture[]>(cacheKey);
  if (Array.isArray(cached)) {
    upcomingCache.set(sportId, cached);
    return cached;
  }

  const marketIds =
    sportId === "sr:sport:2"
      ? "219,225,223,227,228"
      : sportId === "sr:sport:5"
        ? "186,187,188,189"
        : sportId === "sr:sport:1"
          ? "1,18,10,29,16,19,20"
          : "186,219,1,18,225,238";

  const url = `${SPORTY_BASE}/factsCenter/pcUpcomingEvents?sportId=${encodeURIComponent(sportId)}&marketId=${marketIds}&pageSize=80&pageNum=1&option=1&timeline=24&_t=${Date.now()}`;
  const { res } = await sportyFetch(url, budget);
  if (!res || !res.ok) return [];
  const json = await safeJson(res);
  if (json?.__nonJson || json?.bizCode !== 10000) return [];

  const fixtures: NormalizedFixture[] = [];
  const seen = new Set<string>();
  for (const t of json?.data?.tournaments || []) {
    for (const ev of t?.events || []) {
      if (ev?.eventId && !seen.has(ev.eventId)) {
        seen.add(ev.eventId);
        const fx = normalizeEvent(ev);
        if (t?.name && fx.league === "Live Match") fx.league = t.name;
        fixtures.push(fx);
      }
    }
  }
  upcomingCache.set(sportId, fixtures);
  if (fixtures.length > 0) await cachePutJson(cacheKey, fixtures, 60);
  return fixtures;
}

export async function fetchEventAllMarkets(
  eventId: string,
  budget: RequestBudget,
  eventCache?: Map<string, any[]>
): Promise<any[]> {
  if (eventCache?.has(eventId)) return eventCache.get(eventId)!;

  const cacheKey = `event_mkts/${encodeURIComponent(eventId)}`;
  const cached = await cacheGetJson<any[]>(cacheKey);
  if (Array.isArray(cached) && cached.length > 0) {
    eventCache?.set(eventId, cached);
    return cached;
  }

  const url = `${SPORTY_BASE}/factsCenter/event?eventId=${encodeURIComponent(eventId)}&productId=3&_t=${Date.now()}`;
  const { res } = await sportyFetch(url, budget);
  if (!res || !res.ok) return [];
  const json = await safeJson(res);
  if (json?.__nonJson || json?.bizCode !== 10000) return [];

  const mkts: any[] = json?.data?.markets || json?.data?.event?.markets || [];
  if (Array.isArray(mkts) && mkts.length > 0) {
    eventCache?.set(eventId, mkts);
    await cachePutJson(cacheKey, mkts, 45);
  }
  return Array.isArray(mkts) ? mkts : [];
}

export async function generateSportyShareCode(
  selections: Array<{ eventId: string; marketId: string; outcomeId: string; specifier?: string | null }>,
  budget: RequestBudget
) {
  const payload = {
    selections: selections.map((s) => {
      const sel: Record<string, string> = {
        eventId: s.eventId,
        marketId: String(s.marketId),
        outcomeId: String(s.outcomeId),
      };
      if (s.specifier) sel.specifier = s.specifier;
      return sel;
    }),
  };

  const { res } = await sportyFetch(`${SPORTY_BASE}/orders/share`, budget, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res) {
    return { shareCode: null, shareUrl: null, upstreamStatus: 503, upstreamMessage: "Subrequest budget exhausted" };
  }
  const upstreamStatus = res.status;
  const json = await safeJson(res);
  return {
    shareCode: json?.__nonJson ? null : json?.data?.shareCode || null,
    shareUrl: json?.__nonJson ? null : json?.data?.shareURL || null,
    upstreamStatus,
    upstreamMessage: json?.__nonJson ? json.snippet : json?.message,
  };
}

export class SportyBetNgAdapter implements BookmakerAdapter {
  readonly id = "sportybet_ng" as const;
  readonly name = "SportyBet NG";
  readonly live = true;

  async health(budget: RequestBudget): Promise<BookmakerHealth> {
    const cached = await cacheGetJson<BookmakerHealth>("health/sportybet_ng");
    if (cached && cached.reachable) {
      return { ...cached, cached: true };
    }

    const res1Wrap = await sportyFetch(`${SPORTY_BASE}/factsCenter/sportList?productId=3&_t=${Date.now()}`, budget);
    if (res1Wrap.res?.ok) {
      const json = await safeJson(res1Wrap.res);
      const list = Array.isArray(json?.data) ? json.data : [];
      const fixtureCount = list.reduce((s: number, sp: any) => s + (Number(sp?.eventSize) || 0), 0);
      if (!json?.__nonJson && json?.bizCode === 10000 && fixtureCount > 0) {
        const payload: BookmakerHealth = {
          bookmaker: this.id,
          reachable: true,
          fixtureCount,
          sportsCount: list.length,
          upstreamStatus: res1Wrap.res.status,
          timestamp: new Date().toISOString(),
        };
        await cachePutJson("health/sportybet_ng", payload, 30);
        return payload;
      }
    }

    const res2Wrap = await sportyFetch(
      `${SPORTY_BASE}/factsCenter/popularAndSportList?sportId=sr:sport:1&timeline=24&productId=3&_t=${Date.now()}`,
      budget
    );
    if (res2Wrap.res?.ok) {
      const json = await safeJson(res2Wrap.res);
      const list = Array.isArray(json?.data?.sportList) ? json.data.sportList : [];
      const fixtureCount = list.reduce((s: number, sp: any) => s + (Number(sp?.eventSize) || 0), 0);
      if (!json?.__nonJson && json?.bizCode === 10000 && fixtureCount > 0) {
        const payload: BookmakerHealth = {
          bookmaker: this.id,
          reachable: true,
          fixtureCount,
          sportsCount: list.length,
          upstreamStatus: res2Wrap.res.status,
          timestamp: new Date().toISOString(),
        };
        await cachePutJson("health/sportybet_ng", payload, 30);
        return payload;
      }
    }

    return {
      bookmaker: this.id,
      reachable: false,
      fixtureCount: 0,
      upstreamStatus: res1Wrap.res?.status || res2Wrap.res?.status || 502,
      timestamp: new Date().toISOString(),
    };
  }

  async search(keyword: string, budget: RequestBudget): Promise<NormalizedFixture[]> {
    const clean = keyword.trim();
    if (!clean) return [];
    const cacheKey = `search/${encodeURIComponent(clean.toLowerCase())}`;
    const cached = await cacheGetJson<NormalizedFixture[]>(cacheKey);
    if (Array.isArray(cached)) return cached;

    const url = `${SPORTY_BASE}/factsCenter/search?q=${encodeURIComponent(clean)}&_t=${Date.now()}`;
    const { res } = await sportyFetch(url, budget);
    if (!res || !res.ok) return [];
    const json = await safeJson(res);
    if (json?.__nonJson || json?.bizCode !== 10000) return [];

    const results = json?.data?.results || [];
    const fixtures: NormalizedFixture[] = [];
    const seen = new Set<string>();
    for (const g of results) {
      const list = [...(g?.matches?.upcoming || []), ...(g?.matches?.live || [])];
      for (const ev of list) {
        if (ev?.eventId && !seen.has(ev.eventId)) {
          seen.add(ev.eventId);
          fixtures.push(normalizeEvent(ev));
        }
      }
    }
    if (fixtures.length > 0) await cachePutJson(cacheKey, fixtures, 60);
    return fixtures;
  }

  async getMarkets(eventId: string, budget: RequestBudget): Promise<GroupedMarketsResponse> {
    const rawMarkets = await fetchEventAllMarkets(eventId, budget);
    const groups = groupActiveMarkets(rawMarkets);
    const options = [
      ...groups["Game Totals"],
      ...groups["Team Totals"],
      ...groups.Spread,
      ...groups.ML,
      ...groups["1X2/DC/GG"],
    ];
    return {
      bookmaker: this.id,
      eventId,
      totalOptions: options.length,
      groups,
      options,
    };
  }

  async decodeCode(code: string, budget: RequestBudget): Promise<CanonicalSlip> {
    const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleanCode) {
      throw new Error("Please enter a valid SportyBet NG booking code.");
    }

    const url = `${SPORTY_BASE}/orders/share/${encodeURIComponent(cleanCode)}?_t=${Date.now()}`;
    const { res } = await sportyFetch(url, budget);
    if (!res) {
      throw new Error("SportyBet NG request blocked or budget exhausted.");
    }
    const json = await safeJson(res);
    if (json?.__nonJson || json?.bizCode !== 10000 || !json?.data) {
      throw new Error(json?.message || `Booking code "${cleanCode}" not found or expired on SportyBet NG.`);
    }

    const data = json.data;
    const selections: any[] = data?.ticket?.selections || [];
    const outcomesList: any[] = data?.outcomes || [];
    const outcomeByEvent = new Map<string, any>();
    for (const ev of outcomesList) {
      if (ev?.eventId) outcomeByEvent.set(String(ev.eventId), ev);
    }

    const legs: CanonicalLeg[] = [];
    let totalOdds = 1;

    for (let i = 0; i < selections.length; i++) {
      const sel = selections[i];
      const evId = String(sel.eventId || "");
      const ev = outcomeByEvent.get(evId);
      const srId = String(ev?.sport?.id || sel.sportId || "sr:sport:1");
      const sport = SR_SPORT_TO_ID[srId] || "football";
      const homeTeam = String(ev?.homeTeamName || "Home");
      const awayTeam = String(ev?.awayTeamName || "Away");
      const matchName = `${homeTeam} vs ${awayTeam}`;
      const league = ev?.sport?.category?.tournament?.name || ev?.sport?.name || "SportyBet NG";
      const kickoff = formatKickoff(ev?.estimateStartTime);

      const mId = String(sel.marketId || "");
      const oId = String(sel.outcomeId || "");
      const spec: string | null = sel.specifier ? String(sel.specifier) : null;

      // Locate matching market/outcome inside data.outcomes[ev].markets
      let matchedMarket: any = null;
      let matchedOutcome: any = null;
      for (const m of ev?.markets || []) {
        const mSpec = m.specifier ? String(m.specifier) : null;
        if (String(m.id) === mId && (mSpec || null) === (spec || null)) {
          matchedMarket = m;
          matchedOutcome = (m.outcomes || []).find((o: any) => String(o.id) === oId) || null;
          if (matchedOutcome) break;
        }
      }

      const marketName = String(matchedMarket?.name || matchedMarket?.desc || `Market ${mId}`);
      const rawDesc = String(matchedOutcome?.desc || `Outcome ${oId}`);
      const pickLabel = formatOutcomeLabel(mId, rawDesc, spec);
      const odds = parseFloat(matchedOutcome?.odds) || 1.0;
      const active =
        Boolean(ev) &&
        (ev.status === undefined || Number(ev.status) === 0 || Number(ev.status) === 1) &&
        Boolean(matchedMarket && isMarketActive(matchedMarket)) &&
        Boolean(matchedOutcome && isOutcomeActive(matchedOutcome)) &&
        odds > 1.0;

      if (active) totalOdds *= odds;

      const lineNum =
        parseSpecifierNumber(spec, "total") ??
        parseSpecifierNumber(spec, "hcp") ??
        undefined;

      legs.push({
        id: `imp_${i + 1}_${evId.slice(-6)}`,
        raw: `${matchName} — ${pickLabel}`,
        sport,
        sportId: srId,
        league,
        kickoff,
        kickoffMs: Number(ev?.estimateStartTime) || undefined,
        homeTeam,
        awayTeam,
        matchName,
        marketType: inferCanonicalMarketType(mId, marketName),
        line: lineNum,
        sourceBookmaker: this.id,
        sourceEventId: evId,
        status: active ? "active" : "suspended",
        lockedSelection: {
          bookmaker: this.id,
          eventId: evId,
          marketId: mId,
          marketName,
          specifier: spec,
          outcomeId: oId,
          pickLabel,
          odds: +odds.toFixed(2),
          isActive: active,
        },
      });
    }

    return {
      sourceBookmaker: this.id,
      sourceCode: cleanCode,
      shareURL: data.shareURL || `https://www.sportybet.com/ng/?shareCode=${cleanCode}`,
      totalOdds: +totalOdds.toFixed(2),
      legs,
    };
  }

  private async searchFixture(
    teamQuery: string,
    sportHint: string | undefined,
    budget: RequestBudget,
    searchCache: Map<string, NormalizedFixture[]>,
    upcomingCache: Map<string, NormalizedFixture[]>
  ): Promise<{ fixture: NormalizedFixture; score: number; matchedSide: "home" | "away"; related: NormalizedFixture[] }> {
    const queries = buildSearchQueries(teamQuery);
    const candidateMap = new Map<string, NormalizedFixture>();

    if (sportHint) {
      const upList = await fetchUpcomingBySport(sportHint, budget, upcomingCache);
      for (const fx of upList) candidateMap.set(fx.eventId, fx);
    }

    for (const q of queries) {
      const currentBest = findBestEvent(teamQuery, candidateMap.values(), sportHint);
      if (currentBest && currentBest.score >= 0.86) break;

      const k = q.toLowerCase();
      let list = searchCache.get(k);
      if (!list) {
        list = await this.search(q, budget);
        searchCache.set(k, list);
      }
      for (const fx of list) {
        const existing = candidateMap.get(fx.eventId);
        if (!existing || (fx.searchMarkets?.length || 0) > (existing.searchMarkets?.length || 0)) {
          candidateMap.set(fx.eventId, fx);
        }
      }
    }

    let best = findBestEvent(teamQuery, candidateMap.values(), sportHint);
    if (!best) {
      for (const spId of ["sr:sport:1", "sr:sport:2", "sr:sport:5", "sr:sport:20", "sr:sport:4", "sr:sport:23"]) {
        if (spId === sportHint) continue;
        const upList = await fetchUpcomingBySport(spId, budget, upcomingCache);
        for (const fx of upList) candidateMap.set(fx.eventId, fx);
        best = findBestEvent(teamQuery, candidateMap.values(), sportHint);
        if (best && best.score >= 0.7) break;
      }
    }

    return {
      fixture: best ? best.fixture : (null as any),
      score: best ? best.score : 0,
      matchedSide: best ? best.matchedSide : "home",
      related: [...candidateMap.values()].slice(0, 6),
    };
  }

  async book(input: BookRequestInput, budget: RequestBudget): Promise<BookResult> {
    const globalSportHint = resolveSportNameToSrId(input.sport);
    const rawText = typeof input.text === "string" ? input.text : "";
    const inputLegs = Array.isArray(input.legs) ? input.legs : [];
    const overrides = Array.isArray(input.overrides) ? input.overrides : [];

    const parsedLegs = rawText.trim() ? parseRawSlip(rawText, globalSportHint) : [];

    const parsedRawSet = new Set(parsedLegs.map((p) => p.raw));
    const overrideByRaw = new Map<string, ResolvedLeg>();
    const standaloneOverrides: ResolvedLeg[] = [];
    for (const ov of overrides) {
      if (ov?.raw && parsedRawSet.has(ov.raw)) overrideByRaw.set(ov.raw, ov);
      else if (ov?.eventId && ov?.marketId && ov?.outcomeId) standaloneOverrides.push(ov);
    }

    const honored: ResolvedLeg[] = [];
    const unresolved: UnresolvedLeg[] = [];
    const searchCache = new Map<string, NormalizedFixture[]>();
    const upcomingCache = new Map<string, NormalizedFixture[]>();
    const eventCache = new Map<string, any[]>();

    // 1. Process CanonicalLeg[] from Import/Edit or Predict
    for (const cleg of inputLegs) {
      if (cleg?.lockedSelection?.eventId && cleg.lockedSelection.marketId && cleg.lockedSelection.outcomeId) {
        const ls = cleg.lockedSelection;
        honored.push({
          id: cleg.id || crypto.randomUUID().slice(0, 8),
          raw: cleg.raw || `${cleg.matchName} — ${ls.pickLabel}`,
          eventId: String(ls.eventId),
          sport: cleg.sport || "football",
          sportId: cleg.sportId || "sr:sport:1",
          league: cleg.league || "Live Match",
          kickoff: cleg.kickoff || "Upcoming",
          homeTeam: cleg.homeTeam || "",
          awayTeam: cleg.awayTeam || "",
          matchName: cleg.matchName || `${cleg.homeTeam} vs ${cleg.awayTeam}`,
          marketId: String(ls.marketId),
          marketName: ls.marketName,
          specifier: ls.specifier ?? null,
          outcomeId: String(ls.outcomeId),
          pickLabel: ls.pickLabel || `Market ${ls.marketId}`,
          odds: Number(ls.odds) || 1.0,
        });
      } else if (cleg?.raw) {
        parsedLegs.push(...parseRawSlip(cleg.raw, cleg.sportId || globalSportHint));
      }
    }

    // 2. Standalone overrides
    for (const ov of standaloneOverrides) {
      honored.push({
        id: ov.id || crypto.randomUUID().slice(0, 8),
        raw: ov.raw || ov.pickLabel,
        eventId: String(ov.eventId),
        sport: ov.sport || "football",
        sportId: ov.sportId || "sr:sport:1",
        league: ov.league || "Live Match",
        kickoff: ov.kickoff || "Upcoming",
        homeTeam: ov.homeTeam || "",
        awayTeam: ov.awayTeam || "",
        matchName: ov.matchName || ov.eventId,
        marketId: String(ov.marketId),
        specifier: ov.specifier ?? null,
        outcomeId: String(ov.outcomeId),
        pickLabel: ov.pickLabel || `Market ${ov.marketId}`,
        odds: Number(ov.odds) || 1.0,
      });
    }

    // 3. PASS 1: Resolve parsed text legs without halting on errors
    for (const leg of parsedLegs) {
      const ov = overrideByRaw.get(leg.raw);
      if (ov) {
        honored.push({
          id: ov.id || crypto.randomUUID().slice(0, 8),
          raw: leg.raw,
          eventId: String(ov.eventId),
          sport: ov.sport || "football",
          sportId: ov.sportId || "sr:sport:1",
          league: ov.league || "Live Match",
          kickoff: ov.kickoff || "Upcoming",
          homeTeam: ov.homeTeam || "",
          awayTeam: ov.awayTeam || "",
          matchName: ov.matchName || ov.eventId,
          marketId: String(ov.marketId),
          specifier: ov.specifier ?? null,
          outcomeId: String(ov.outcomeId),
          pickLabel: ov.pickLabel || `Market ${ov.marketId}`,
          odds: Number(ov.odds) || 1.0,
        });
        continue;
      }

      const found = await this.searchFixture(leg.teamQuery, leg.sportHint, budget, searchCache, upcomingCache);
      if (!found.fixture) {
        unresolved.push({
          id: crypto.randomUUID().slice(0, 8),
          raw: leg.raw,
          type: "unmatched_team",
          fixture: null,
          reason: `Fixture "${leg.teamQuery}" not found on SportyBet NG.`,
          availableOptions: [],
          suggestions: found.related.map((e) => `[${e.sport}] ${e.homeTeam} vs ${e.awayTeam}`),
        });
        continue;
      }

      const fixture = found.fixture;
      let rawMarkets = await fetchEventAllMarkets(fixture.eventId, budget, eventCache);
      if (!rawMarkets.length && fixture.searchMarkets?.length) {
        rawMarkets = fixture.searchMarkets;
      }

      const intent = resolveMarketIntent(leg, fixture, found.matchedSide);
      const exact = intent ? findExactLiveMarket(rawMarkets, intent, fixture) : null;

      if (exact) {
        honored.push({
          id: crypto.randomUUID().slice(0, 8),
          raw: leg.raw,
          eventId: fixture.eventId,
          sport: fixture.sport,
          sportId: fixture.sportId,
          league: fixture.league,
          kickoff: fixture.kickoff,
          homeTeam: fixture.homeTeam,
          awayTeam: fixture.awayTeam,
          matchName: `${fixture.homeTeam} vs ${fixture.awayTeam}`,
          marketId: exact.marketId,
          marketName: exact.marketName,
          specifier: exact.specifier,
          outcomeId: exact.outcomeId,
          pickLabel: exact.outcomeDesc,
          odds: exact.odds,
        });
      } else {
        const grouped = groupActiveMarkets(rawMarkets);
        const availableOptions = flattenBalancedOptions(grouped, 24);
        unresolved.push({
          id: crypto.randomUUID().slice(0, 8),
          raw: leg.raw,
          type: "unavailable_option",
          fixture,
          reason: intent
            ? `Exact market "${intent.label}" is unavailable or suspended on SportyBet NG.`
            : `Could not map market "${leg.optionRaw || leg.raw}". Pick a live market below.`,
          availableOptions,
        });
      }
    }

    // 4. PASS 2: Generate live booking code for all honored selections
    let bookingCode: string | null = null;
    let shareURL: string | null = null;
    let upstreamStatus: number | undefined;
    let upstreamMessage: string | undefined;

    if (honored.length > 0) {
      const shareRes = await generateSportyShareCode(honored, budget);
      bookingCode = shareRes.shareCode;
      shareURL = shareRes.shareUrl;
      upstreamStatus = shareRes.upstreamStatus;
      upstreamMessage = shareRes.upstreamMessage;
    }

    const totalOdds = honored.length
      ? +honored.reduce((acc, h) => acc * (Number(h.odds) || 1), 1).toFixed(2)
      : 0;

    return {
      bookmaker: this.id,
      bookingCode,
      shareURL,
      totalOdds,
      summary: {
        total: honored.length + unresolved.length,
        honored: honored.length,
        unresolved: unresolved.length,
      },
      honored,
      unresolved,
      upstreamStatus,
      upstreamMessage,
    };
  }
}
