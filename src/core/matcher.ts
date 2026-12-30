// src/core/matcher.ts — Unified Team/Player Normalization, "Last, First" Matching, editDistance1 & TEAM_ALIASES

import { NormalizedFixture } from "./schema";

export const TEAM_ALIASES: Record<string, string> = {
  "manchester united": "man utd",
  "manchester utd": "man utd",
  "manchester city": "man city",
  "nottingham forest": "nottingham",
  "tottenham hotspur": "tottenham",
  "wolverhampton wanderers": "wolves",
  "brighton and hove albion": "brighton",
  "west ham united": "west ham",
  "newcastle united": "newcastle",
  "sheffield united": "sheffield utd",
  "st mirren": "st. mirren",
};

export const TEAM_QUERY_ALIASES: Record<string, string[]> = {
  beijing: ["Shougang", "Beijing"],
  zhejiang: ["Zhejiang", "Guangsha"],
  girona: ["Basquet Girona", "Girona"],
  aris: ["Aris"],
  shandong: ["Shandong"],
  shanxi: ["Shanxi"],
  qingdao: ["Qingdao"],
  tianjin: ["Tianjin"],
  psg: ["Paris Saint-Germain", "Paris"],
  barca: ["Barcelona"],
  spurs: ["Tottenham"],
  wolves: ["Wolverhampton"],
  man: ["Manchester", "Man Utd", "Man City"],
  utd: ["United"],
  atleti: ["Atletico Madrid"],
  bvb: ["Borussia Dortmund", "Dortmund"],
  bayern: ["Bayern Munich", "Bayern"],
  lakers: ["Los Angeles Lakers", "Lakers"],
  clippers: ["Los Angeles Clippers", "Clippers"],
  gsw: ["Golden State Warriors", "Golden State"],
  okc: ["Oklahoma City Thunder", "Oklahoma"],
  sixers: ["Philadelphia 76ers", "Philadelphia"],
  "76ers": ["Philadelphia 76ers", "Philadelphia"],
  mavs: ["Dallas Mavericks", "Dallas"],
  nuggets: ["Denver Nuggets", "Denver"],
  celtics: ["Boston Celtics", "Boston"],
  bucks: ["Milwaukee Bucks", "Milwaukee"],
  knicks: ["New York Knicks", "New York"],
  nets: ["Brooklyn Nets", "Brooklyn"],
  heat: ["Miami Heat", "Miami"],
  suns: ["Phoenix Suns", "Phoenix"],
};

export const GENERIC_TEAM_WORDS = new Set([
  "the", "and", "club", "basket", "basquet", "city", "united", "utd", "real",
  "sporting", "athletic", "atletico", "inter", "fc", "cf", "sc", "ac",
  "afc", "bc", "cb", "bk", "fk", "sk", "ud", "cd", "sd", "de", "la", "el",
  "town", "rovers", "wanderers", "hotspur", "albion", "team",
]);

export function normalizeStr(str: string): string {
  let s = String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/,/g, " ")
    .replace(/[^a-z0-9\s.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (TEAM_ALIASES[s]) {
    s = TEAM_ALIASES[s];
  }

  return s
    .replace(
      /\b(fc|cf|sc|ac|afc|ud|cd|sd|bk|fk|sk|bc|cb|basquet|baloncesto|midea|hi-speed|kirin|vs|v)\b/g,
      " "
    )
    .replace(/\./g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractLastName(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.includes(",")) return normalizeStr(s.split(",")[0]);
  const parts = normalizeStr(s)
    .split(" ")
    .filter((p) => p.length > 1 && !/^[a-z]$/.test(p));
  return parts.length ? parts[parts.length - 1] : normalizeStr(s);
}

export function editDistance1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      if (++diffs > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else {
        i++;
        j++;
      }
    }
  }
  return diffs + (a.length - i) + (b.length - j) <= 1;
}

export function diceSimilarity(a: string, b: string): number {
  const s1 = normalizeStr(a);
  const s2 = normalizeStr(b);
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;

  const t1 = s1.split(" ").filter(Boolean);
  const t2 = s2.split(" ").filter(Boolean);

  // Order-insensitive exact token set match: "Carlos Alcaraz" === "Alcaraz, Carlos"
  if (t1.length > 0 && t1.length === t2.length) {
    const set2 = new Set(t2);
    if (t1.every((t) => set2.has(t))) return 1.0;
  }

  // Subset token match: "Alcaraz" in "Alcaraz, Carlos" or "Goto" in "Goto, Reina"
  const set1 = new Set(t1);
  const set2 = new Set(t2);
  const allT1InT2 = t1.length > 0 && t1.every((t) => t.length >= 2 && set2.has(t));
  const allT2InT1 = t2.length > 0 && t2.every((t) => t.length >= 2 && set1.has(t));
  if (allT1InT2 || allT2InT1) return 0.96;

  if (s2.includes(s1) || s1.includes(s2)) return 0.92;

  // Last-name priority + editDistance1 typo tolerance (ported from rare-picks)
  const lastA = extractLastName(a);
  const lastB = extractLastName(b);
  if (
    lastA &&
    lastB &&
    lastA.length >= 4 &&
    lastB.length >= 4 &&
    !GENERIC_TEAM_WORDS.has(lastA) &&
    !GENERIC_TEAM_WORDS.has(lastB)
  ) {
    if (lastA === lastB) return 0.91;
    if (lastA.startsWith(lastB) || lastB.startsWith(lastA)) return 0.86;
    if (lastA.length >= 5 && lastB.length >= 5 && editDistance1(lastA, lastB)) return 0.84;
  }

  // Partial token overlap with editDistance1 fallback for distinctive tokens
  let shared = 0;
  for (const t of t1) {
    if (t.length < 3) continue;
    if (set2.has(t)) {
      shared += 1;
    } else if (
      t.length >= 5 &&
      !GENERIC_TEAM_WORDS.has(t) &&
      t2.some((tb) => tb.length >= 5 && editDistance1(t, tb))
    ) {
      shared += 0.85;
    }
  }
  const tokenScore =
    shared > 0
      ? Math.max(
          (2 * shared) / (t1.length + t2.length),
          (shared / Math.min(t1.length, t2.length)) * 0.88
        )
      : 0;

  const getBigrams = (s: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
  };
  const b1 = getBigrams(s1);
  const b2 = getBigrams(s2);
  let overlap = 0;
  for (const [bg, c] of b1) {
    const c2 = b2.get(bg);
    if (c2) overlap += Math.min(c, c2);
  }
  const denom = s1.length - 1 + (s2.length - 1);
  const dice = denom > 0 ? (2 * overlap) / denom : 0;
  return Math.max(dice, tokenScore);
}

export function extractDistinctiveToken(name: string): string {
  const n = normalizeStr(name);
  if (n.includes("man utd")) return "Man Utd";
  if (n.includes("man city")) return "Man City";
  const words = name
    .replace(/,/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/[^a-zA-Z0-9'-]/g, ""))
    .filter((w) => w.length >= 3 && !GENERIC_TEAM_WORDS.has(w.toLowerCase()));
  if (words.length === 0) return name.trim();
  return words[words.length - 1];
}

export function buildSearchQueries(teamQuery: string): string[] {
  const parts = teamQuery
    .split(/\s+(?:vs\.?|v\.?|-)\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

  const queries: string[] = [];
  const addU = (q: string) => {
    const c = q.trim();
    if (c.length >= 2 && !queries.some((x) => x.toLowerCase() === c.toLowerCase())) {
      queries.push(c);
    }
  };

  if (parts.length >= 2) {
    addU(extractDistinctiveToken(parts[0]));
    addU(parts[0]);
    addU(extractDistinctiveToken(parts[1]));
    addU(parts[1]);
  } else {
    addU(teamQuery);
    addU(extractDistinctiveToken(teamQuery));
  }

  for (const part of parts.length ? parts : [teamQuery]) {
    const words = part
      .replace(/,/g, " ")
      .split(/\s+/)
      .map((w) => w.replace(/[^a-zA-Z0-9]/g, ""))
      .filter((w) => w.length >= 3 && !GENERIC_TEAM_WORDS.has(w.toLowerCase()));
    if (words.length > 0) {
      addU(words[0]);
      for (const w of words) {
        const aliases = TEAM_QUERY_ALIASES[w.toLowerCase()];
        if (aliases) aliases.forEach(addU);
      }
    }
  }
  return queries.slice(0, 6);
}

export function findBestEvent(
  query: string,
  candidates: Iterable<NormalizedFixture>,
  sportHint?: string
): { fixture: NormalizedFixture; score: number; matchedSide: "home" | "away" } | null {
  const parts = query
    .split(/\s+(?:vs\.?|v\.?|-)\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

  let best: { fixture: NormalizedFixture; score: number; matchedSide: "home" | "away" } | null =
    null;

  for (const fx of candidates) {
    let baseScore = 0;
    let matchedSide: "home" | "away" = "home";

    if (parts.length >= 2) {
      const directH = diceSimilarity(parts[0], fx.homeTeam);
      const directA = diceSimilarity(parts[1], fx.awayTeam);
      const swappedH = diceSimilarity(parts[0], fx.awayTeam);
      const swappedA = diceSimilarity(parts[1], fx.homeTeam);
      const direct = (directH + directA) / 2;
      const swapped = (swappedH + swappedA) / 2;
      const directBoth = directH >= 0.55 && directA >= 0.55 ? 0.08 : 0;
      const swappedBoth = swappedH >= 0.55 && swappedA >= 0.55 ? 0.08 : 0;
      const dTotal = direct + directBoth;
      const sTotal = swapped + swappedBoth;
      baseScore = Math.max(dTotal, sTotal);
      matchedSide = dTotal >= sTotal ? "home" : "away";
    } else {
      const h = diceSimilarity(query, fx.homeTeam);
      const a = diceSimilarity(query, fx.awayTeam);
      baseScore = Math.max(h, a);
      matchedSide = h >= a ? "home" : "away";
    }

    let adjusted = baseScore;
    if (sportHint && baseScore >= 0.45) {
      if (fx.sportId === sportHint) adjusted += 0.16;
      else if (sportHint === "sr:sport:2" && fx.sportId === "sr:sport:1") adjusted -= 0.14;
    }

    if (!best || adjusted > best.score) {
      best = { fixture: fx, score: adjusted, matchedSide };
    }
  }

  return best && best.score >= 0.55 ? best : null;
}

export function resolveTargetSide(targetName: string, fixture: NormalizedFixture): "home" | "away" {
  const hScore = diceSimilarity(targetName, fixture.homeTeam);
  const aScore = diceSimilarity(targetName, fixture.awayTeam);
  return hScore >= aScore ? "home" : "away";
}
