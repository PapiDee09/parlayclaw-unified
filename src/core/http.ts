// src/core/http.ts — Unified SportyBet NG HTTP Client, Edge Cache, Safe JSON, Request Budget & 403 Circuit Breaker

export const SPORTY_BASE = "https://www.sportybet.com/api/ng";

export const SPORTY_GET_HEADERS: Record<string, string> = {
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Clientid": "web",
  "Operid": "2",
  "Platform": "web",
  "Current-Country": "NG",
  "Origin": "https://www.sportybet.com",
  "Referer": "https://www.sportybet.com/ng/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

export const SPORTY_POST_HEADERS: Record<string, string> = {
  ...SPORTY_GET_HEADERS,
  "Content-Type": "application/json",
};

export interface RelayConfig {
  url: string;
  secret: string;
}

export interface RequestBudget {
  count: number;
  max: number;
  blocked403: number;
  relay?: RelayConfig;
}

export function createRequestBudget(max = 42, relay?: RelayConfig): RequestBudget {
  return { count: 0, max, blocked403: 0, relay };
}

export async function safeJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { __nonJson: true, status: res.status, snippet: text.slice(0, 200) };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isMarketActive(m: any): boolean {
  if (!m) return false;
  if (m.status === undefined || m.status === null) return true;
  return Number(m.status) === 0;
}

export function isOutcomeActive(o: any): boolean {
  if (!o) return false;
  if (o.isActive === undefined || o.isActive === null) return true;
  return (
    o.isActive === 1 ||
    o.isActive === true ||
    o.isActive === "1" ||
    Number(o.isActive) === 1
  );
}

export async function cacheGetJson<T>(keyPath: string): Promise<T | null> {
  try {
    const cache = (caches as any)?.default;
    if (!cache) return null;
    const req = new Request(`https://parlay.rarespace.work/__cache_v4/${keyPath}`);
    const hit = await cache.match(req);
    if (!hit) return null;
    const parsed = await safeJson(hit);
    return parsed?.__nonJson ? null : (parsed as T);
  } catch {
    return null;
  }
}

export async function cachePutJson(keyPath: string, data: unknown, ttlSeconds = 60): Promise<void> {
  try {
    const cache = (caches as any)?.default;
    if (!cache) return;
    const req = new Request(`https://parlay.rarespace.work/__cache_v4/${keyPath}`);
    await cache.put(
      req,
      new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${ttlSeconds}`,
        },
      })
    );
  } catch {
    // Ignore cache write errors
  }
}

function shouldUseRelayDirect(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === "www.msport.com" ||
      host === "www.bet9ja.com" ||
      host === "sports.bet9ja.com" ||
      host === "web.bet9ja.com" ||
      host === "www.betking.com" ||
      host === "sportsapicdn-desktop.betking.com"
    );
  } catch {
    return false;
  }
}

async function fetchViaRelay(
  url: string,
  headers: Record<string, string>,
  relay: RelayConfig,
  init?: RequestInit
): Promise<Response> {
  const endpoint = relay.url.replace(/\/+$/, "") + "/relay";
  const method = (init?.method || "GET").toUpperCase();
  const body = typeof init?.body === "string" ? init.body : undefined;
  return fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${relay.secret}`,
    },
    body: JSON.stringify({ url, method, headers, body }),
  });
}

export async function upstreamFetch(
  url: string,
  baseHeaders: Record<string, string>,
  budget: RequestBudget,
  init?: RequestInit
): Promise<{ res: Response | null; budgetExhausted?: boolean; circuitBroken?: boolean }> {
  const isPost = (init?.method || "GET").toUpperCase() === "POST";

  if (!isPost && budget.blocked403 >= 3) {
    return { res: null, circuitBroken: true };
  }

  const limit = isPost ? budget.max + 4 : budget.max;
  if (budget.count >= limit) {
    return { res: null, budgetExhausted: true };
  }

  const headers: Record<string, string> = isPost
    ? { ...baseHeaders, "Content-Type": "application/json" }
    : { ...baseHeaders };

  const hasRelay = Boolean(budget.relay?.url && budget.relay?.secret);
  const useRelayFirst = hasRelay && shouldUseRelayDirect(url);

  budget.count++;
  let res = useRelayFirst
    ? await fetchViaRelay(url, headers, budget.relay!, init)
    : await fetch(url, { ...init, headers });

  if (res.status === 403) {
    budget.blocked403++;
    // SportyBet NG (or any direct host) 403 fallback through Railway non-CF relay
    if (!useRelayFirst && hasRelay && budget.count < limit) {
      try {
        await res.body?.cancel();
      } catch {}
      budget.count++;
      res = await fetchViaRelay(url, headers, budget.relay!, init);
      return { res };
    }
  }

  if (
    (res.status === 403 || res.status === 429 || res.status >= 500) &&
    budget.count < limit &&
    (isPost || budget.blocked403 < 3)
  ) {
    try {
      await res.body?.cancel();
    } catch {}
    await sleep(280);
    const retryUrl = isPost ? url : url.replace(/_t=\d+/, "_t=" + (Date.now() + 17));
    budget.count++;
    res = useRelayFirst
      ? await fetchViaRelay(retryUrl, headers, budget.relay!, init)
      : await fetch(retryUrl, { ...init, headers });
    if (res.status === 403) {
      budget.blocked403++;
    }
  }

  return { res };
}

export async function sportyFetch(
  url: string,
  budget: RequestBudget,
  init?: RequestInit
): Promise<{ res: Response | null; budgetExhausted?: boolean; circuitBroken?: boolean }> {
  return upstreamFetch(url, SPORTY_GET_HEADERS, budget, init);
}
