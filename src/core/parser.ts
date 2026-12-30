// src/core/parser.ts — Universal 27-Sport Messy-Text Slip Parser

export const SR_SPORT_TO_ID: Record<string, string> = {
  "sr:sport:1": "football",
  "sr:sport:2": "basketball",
  "sr:sport:3": "baseball",
  "sr:sport:4": "ice_hockey",
  "sr:sport:5": "tennis",
  "sr:sport:6": "handball",
  "sr:sport:10": "boxing",
  "sr:sport:12": "rugby",
  "sr:sport:13": "aussie_rules",
  "sr:sport:16": "american_football",
  "sr:sport:19": "snooker",
  "sr:sport:20": "table_tennis",
  "sr:sport:21": "cricket",
  "sr:sport:22": "darts",
  "sr:sport:23": "volleyball",
  "sr:sport:24": "field_hockey",
  "sr:sport:26": "waterpolo",
  "sr:sport:29": "futsal",
  "sr:sport:31": "badminton",
  "sr:sport:34": "beach_volley",
  "sr:sport:109": "esports",
  "sr:sport:110": "esports",
  "sr:sport:111": "esports",
  "sr:sport:117": "mma",
  "sr:sport:137": "efootball",
  "sr:sport:153": "ebasketball",
  "sr:sport:194": "esports",
};

const SPORT_MATCHERS: Array<[RegExp, string]> = [
  [/\b(table\s*tennis|ping\s*pong|t\.?tennis|tt\s*elite|setka\s*cup|czech\s*liga\s*pro)\b/i, "sr:sport:20"],
  [/\b(beach\s*volley|beach\s*volleyball)\b/i, "sr:sport:34"],
  [/\b(ice\s*hockey|hockey|nhl|khl|shl|ahl)\b/i, "sr:sport:4"],
  [/\b(field\s*hockey)\b/i, "sr:sport:24"],
  [/\b(american\s*football|nfl|ncaaf|cfl)\b/i, "sr:sport:16"],
  [/\b(efootball|e-football|esoccer|fifa\s*esports)\b/i, "sr:sport:137"],
  [/\b(ebasketball|e-basketball|nba\s*2k)\b/i, "sr:sport:153"],
  [/\b(football|soccer|epl|premier\s*league|la\s*liga|laliga|serie\s*a|bundesliga|ligue\s*1|ucl|champions\s*league|europa\s*league|npfl|mls|eredivisie|super\s*lig)\b/i, "sr:sport:1"],
  [/\b(basketball|basket|nba|wnba|ncaa|nbl|cba|euroleague|eurocup|liga\s*acb|acb|aba\s*liga|kbl|nbb|bsl|b\.?league|basquet|baloncesto)\b/i, "sr:sport:2"],
  [/\b(tennis|atp|wta|itf|challenger|wimbledon|roland\s*garros|us\s*open|australian\s*open)\b/i, "sr:sport:5"],
  [/\b(baseball|mlb|npb|kbo)\b/i, "sr:sport:3"],
  [/\b(handball|ehf)\b/i, "sr:sport:6"],
  [/\b(boxing)\b/i, "sr:sport:10"],
  [/\b(rugby|nrl|super\s*rugby|six\s*nations|premiership\s*rugby)\b/i, "sr:sport:12"],
  [/\b(aussie\s*rules|australian\s*rules|afl)\b/i, "sr:sport:13"],
  [/\b(snooker)\b/i, "sr:sport:19"],
  [/\b(cricket|ipl|bbl|t20|odi|big\s*bash|psl)\b/i, "sr:sport:21"],
  [/\b(darts|pdc)\b/i, "sr:sport:22"],
  [/\b(volleyball|volley|plusliga|cev)\b/i, "sr:sport:23"],
  [/\b(water\s*polo|waterpolo)\b/i, "sr:sport:26"],
  [/\b(futsal)\b/i, "sr:sport:29"],
  [/\b(badminton|bwf)\b/i, "sr:sport:31"],
  [/\b(mma|ufc|bellator|pfl|one\s*championship)\b/i, "sr:sport:117"],
  [/\b(esports|e-sports|cs2|csgo|counter-strike|dota\s*2?|league\s*of\s*legends|lol|valorant)\b/i, "sr:sport:109"],
];

export interface ParsedLeg {
  raw: string;
  teamQuery: string;
  optionRaw: string;
  isTeamTotal: boolean;
  ttDirection?: "over" | "under";
  ttLine?: string;
  winnerTargetName?: string;
  hcpTargetName?: string;
  hcpLine?: number;
  sportHint?: string;
}

export function resolveSportNameToSrId(input?: string): string | undefined {
  const s = String(input || "").trim();
  if (!s) return undefined;
  if (/^sr:sport:\d+$/i.test(s)) return s.toLowerCase();
  for (const [re, srId] of SPORT_MATCHERS) {
    if (re.test(s)) return srId;
  }
  return undefined;
}

function inferSportHint(
  raw: string,
  optionRaw: string,
  ttLine?: string,
  explicitSport?: string
): string | undefined {
  if (explicitSport) return explicitSport;
  const byName = resolveSportNameToSrId(raw);
  if (byName) return byName;
  const lineStr = ttLine || optionRaw.match(/(\d+(?:\.\d+)?)/)?.[1];
  const lineNum = lineStr ? parseFloat(lineStr) : NaN;
  if (Number.isFinite(lineNum) && lineNum > 50) return "sr:sport:2";
  if (/\b(gg|ng|btts|1x|x2|draw|dnb)\b/i.test(optionRaw)) return "sr:sport:1";
  return undefined;
}

function stripLeadingSportTag(line: string): { cleaned: string; sportHint?: string } {
  const bracket = line.match(/^[\[\(]([^\]\)]+)[\]\)]\s*(.+)$/);
  if (bracket) {
    const sp = resolveSportNameToSrId(bracket[1]);
    if (sp) return { cleaned: bracket[2].trim(), sportHint: sp };
  }
  const prefix = line.match(/^([A-Za-z0-9.\s/-]{2,24})\s*(?::|\||—|–|\s-\s)\s*(.+)$/);
  if (prefix) {
    const sp = resolveSportNameToSrId(prefix[1]);
    if (sp && !/\bvs\.?\b/i.test(prefix[1])) {
      return { cleaned: prefix[2].trim(), sportHint: sp };
    }
  }
  return { cleaned: line };
}

function sanitizeMashedInput(input: string): string {
  return String(input || "")
    .replace(
      /(\bto\s+win)\s+(?=[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z.'-]+){0,3}\s+(?:ML|win|to\s+win)\s+vs\.?\b)/gi,
      "$1\n"
    )
    .replace(
      /(\bto\s+win)\s+(?=[A-Z][A-Za-z.'-]*(?:\s+[A-Za-z.'-]+){0,3}\s+vs\.?\s+)/g,
      "$1\n"
    );
}

function stripNoiseAndOdds(line: string): string {
  return line
    .replace(/^[\d.)\-*•➤►✓✔✅🔥⚡⚽🏀🎾🏒🏐🏈🎯\u{1F300}-\u{1FAFF}\s]+/gu, "")
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, "")
    .replace(/^\[?\d{1,2}:\d{2}(?:\s*(?:UTC|WAT|GMT|CET|EST|PST))?\]?\s*(?:\||:|-)?\s*/i, "")
    .replace(/\s*\(\s*@?\d+\.\d{1,3}\s*\)\s*$/g, "")
    .replace(/\s*@\s*\d+\.\d{1,3}\s*$/g, "")
    .trim();
}

function isNonPickHeaderLine(line: string): boolean {
  if (!line || line.length < 3) return true;
  if (/^[-=_*#~]{3,}$/.test(line)) return true;
  if (
    /^(booking\s*code|share\s*code|total\s*odds|stake|est\.?\s*return|parlayclaw|rarepicks|sportybet|bet9ja|1xbet|msport|today'?s?\s*picks?|tips?)\s*[:\-]?/i.test(
      line
    )
  ) {
    return true;
  }
  return false;
}

export function parseRawSlip(input: string, globalSportHint?: string): ParsedLeg[] {
  return sanitizeMashedInput(input)
    .split(/\r?\n/)
    .map((line) => stripNoiseAndOdds(line))
    .filter((line) => !isNonPickHeaderLine(line))
    .map((origRaw) => {
      const { cleaned: raw, sportHint: tagSport } = stripLeadingSportTag(origRaw);
      const explicitSport = tagSport || globalSportHint;

      // 1. Explicit Team Total syntax: "Tianjin Pioneers Team Over 92.5"
      const ttMatch = raw.match(
        /^(.+?)\s+(?:team\s+total|team|tt)\s+(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/i
      );
      if (ttMatch) {
        const isOver = ttMatch[2].toLowerCase().startsWith("o");
        const optionRaw = `Team ${isOver ? "Over" : "Under"} ${ttMatch[3]}`;
        return {
          raw: origRaw,
          teamQuery: ttMatch[1].trim(),
          optionRaw,
          isTeamTotal: true,
          ttDirection: isOver ? "over" : "under",
          ttLine: ttMatch[3],
          sportHint: inferSportHint(raw, optionRaw, ttMatch[3], explicitSport),
        };
      }

      // 2. Format A & Delimited syntax: "Alcaraz, Carlos → Alcaraz -3.5", "TeamA vs TeamB - TeamA to win"
      const delimMatch = raw.match(/^(.+?)\s*(?:→|->|=>|\||:|—|–|\s-\s)\s*(.+)$/);
      if (delimMatch) {
        const left = delimMatch[1].trim();
        const opt = delimMatch[2].trim();

        const innerTT = opt.match(
          /^(?:team\s+total|team|tt|home\s+team|away\s+team|home|away)\s+(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/i
        );
        if (innerTT) {
          const isOver = innerTT[1].toLowerCase().startsWith("o");
          return {
            raw: origRaw,
            teamQuery: left,
            optionRaw: opt,
            isTeamTotal: true,
            ttDirection: isOver ? "over" : "under",
            ttLine: innerTT[2],
            sportHint: inferSportHint(raw, opt, innerTT[2], explicitSport),
          };
        }

        // Format A: Named Winner after delimiter
        const namedWin = opt.match(/^(.+?)\s+(?:to\s+win|win|ml|moneyline)$/i);
        if (namedWin) {
          const target = namedWin[1].trim();
          if (!/^(home|away|1|2|ht|1h|1st\s+half|1st\s+set|set\s*1)$/i.test(target)) {
            return {
              raw: origRaw,
              teamQuery: left,
              optionRaw: opt,
              isTeamTotal: false,
              winnerTargetName: target,
              sportHint: inferSportHint(raw, opt, undefined, explicitSport),
            };
          }
        }

        // Format A2: Named Handicap after delimiter ("Alcaraz -3.5", "Arsenal (-1.5)")
        const namedHcp = opt.match(
          /^(.+?)\s+(?:(?:game\s+|set\s+|asian\s+)?(?:hcp|ah|eh|handicap|spread)\s*)?\(?\s*([+-]\d+(?:\.\d+)?)\s*\)?$/i
        );
        if (namedHcp) {
          const target = namedHcp[1].trim();
          const val = parseFloat(namedHcp[2]);
          if (
            Number.isFinite(val) &&
            !/^(home|away|hcp|ah|eh|handicap|spread|game\s+hcp|set\s+hcp|asian\s+hcp)$/i.test(target)
          ) {
            return {
              raw: origRaw,
              teamQuery: left,
              optionRaw: opt,
              isTeamTotal: false,
              hcpTargetName: target,
              hcpLine: val,
              sportHint: inferSportHint(raw, opt, undefined, explicitSport),
            };
          }
        }

        // Format A3: Named Team Total after delimiter ("Bilbao Over 95.5")
        const namedTT = opt.match(/^(.+?)\s+(over|ov|o|under|un|u)\s*(\d+(?:\.\d+)?)$/i);
        if (namedTT) {
          const target = namedTT[1].trim();
          if (
            !/^(total|match|game|games|points|goals|ht|1h|1st\s+half|2nd\s+half|corners?|cards?|1|2|x|1x|x2|12|home|away|draw)$/i.test(
              target
            )
          ) {
            const isOver = namedTT[2].toLowerCase().startsWith("o");
            return {
              raw: origRaw,
              teamQuery: left,
              optionRaw: `${target} ${isOver ? "Over" : "Under"} ${namedTT[3]}`,
              isTeamTotal: true,
              ttDirection: isOver ? "over" : "under",
              ttLine: namedTT[3],
              hcpTargetName: target,
              sportHint: inferSportHint(raw, opt, namedTT[3], explicitSport),
            };
          }
        }

        return {
          raw: origRaw,
          teamQuery: left,
          optionRaw: opt,
          isTeamTotal: false,
          sportHint: inferSportHint(raw, opt, undefined, explicitSport),
        };
      }

      // 3. Format B (Inline ML / Win BEFORE vs)
      const inlineLeft = raw.match(/^(.+?)\s+(?:to\s+win|win|ml|moneyline)\s+(?:vs\.?|v\.?)\s+(.+)$/i);
      if (inlineLeft) {
        const leftTeam = inlineLeft[1].trim();
        const rightTeam = inlineLeft[2].trim();
        return {
          raw: origRaw,
          teamQuery: `${leftTeam} vs ${rightTeam}`,
          optionRaw: `${leftTeam} ML`,
          isTeamTotal: false,
          winnerTargetName: leftTeam,
          sportHint: inferSportHint(raw, "", undefined, explicitSport),
        };
      }

      // 4. Format B (Inline ML / Win AFTER vs)
      const inlineRight = raw.match(/^(.+?)\s+(?:vs\.?|v\.?)\s+(.+?)\s+(?:to\s+win|win|ml|moneyline)$/i);
      if (inlineRight) {
        const leftTeam = inlineRight[1].trim();
        const rightTeam = inlineRight[2].trim();
        return {
          raw: origRaw,
          teamQuery: `${leftTeam} vs ${rightTeam}`,
          optionRaw: `${rightTeam} ML`,
          isTeamTotal: false,
          winnerTargetName: rightTeam,
          sportHint: inferSportHint(raw, "", undefined, explicitSport),
        };
      }

      // 5. Format C (Natural tail syntax)
      const tailMatch = raw.match(
        /^(.+?)\s+(over\s*\d+(?:\.\d+)?|under\s*\d+(?:\.\d+)?|ov\s*\d+(?:\.\d+)?|un\s*\d+(?:\.\d+)?|o\s*\d+(?:\.\d+)?|u\s*\d+(?:\.\d+)?|home\s*[+-]\d+(?:\.\d+)?|away\s*[+-]\d+(?:\.\d+)?|hcp\s*[+-]\d+(?:\.\d+)?|[+-]\d+(?:\.\d+)?|to\s+win|home win|away win|win|ml|moneyline|draw|1x|x2|12|gg|ng|btts yes|btts no|btts|dnb [12]|1|2|x)$/i
      );
      if (tailMatch) {
        const teamPart = tailMatch[1].trim();
        const opt = tailMatch[2].trim();
        const isSingleWin =
          /^(?:to\s+win|win|ml|moneyline)$/i.test(opt) && !/\s+(?:vs\.?|v\.?|-)\s+/i.test(teamPart);
        return {
          raw: origRaw,
          teamQuery: teamPart,
          optionRaw: opt,
          isTeamTotal: false,
          winnerTargetName: isSingleWin ? teamPart : undefined,
          sportHint: inferSportHint(raw, opt, undefined, explicitSport),
        };
      }

      return {
        raw: origRaw,
        teamQuery: raw,
        optionRaw: "",
        isTeamTotal: false,
        sportHint: inferSportHint(raw, "", undefined, explicitSport),
      };
    });
}
