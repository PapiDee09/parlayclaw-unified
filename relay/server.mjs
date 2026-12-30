// relay/server.mjs — Zero-dependency Non-Cloudflare Egress Relay for ParlayClaw Unified
import http from "node:http";

const PORT = Number(process.env.PORT || 8080);
const RELAY_SECRET = process.env.RELAY_SECRET || "";

const ALLOWED_HOSTS = new Set([
  "www.msport.com",
  "www.bet9ja.com",
  "sports.bet9ja.com",
  "web.bet9ja.com",
  "www.betking.com",
  "sportsapicdn-desktop.betking.com",
  "www.sportybet.com",
]);

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      return sendJson(res, 200, { ok: true, service: "parlayclaw-relay", allowlist: [...ALLOWED_HOSTS] });
    }

    if (req.method !== "POST" || req.url !== "/relay") {
      return sendJson(res, 404, { error: "Not found" });
    }

    if (!RELAY_SECRET || req.headers.authorization !== `Bearer ${RELAY_SECRET}`) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

    let target;
    try {
      target = new URL(String(payload.url || ""));
    } catch {
      return sendJson(res, 400, { error: "Invalid upstream URL" });
    }

    if (target.protocol !== "https:" || !ALLOWED_HOSTS.has(target.hostname)) {
      return sendJson(res, 403, { error: `Hostname not allowlisted: ${target.hostname}` });
    }

    const method = String(payload.method || "GET").toUpperCase();
    const headers = typeof payload.headers === "object" && payload.headers ? { ...payload.headers } : {};
    delete headers.host;
    delete headers["content-length"];

    const upstreamRes = await fetch(target.toString(), {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : payload.body,
    });

    const rawBody = await upstreamRes.text();
    const outHeaders = {
      "Content-Type": upstreamRes.headers.get("content-type") || "application/json; charset=utf-8",
      "X-Relay-Upstream-Status": String(upstreamRes.status),
    };
    res.writeHead(upstreamRes.status, outHeaders);
    res.end(rawBody);
  } catch (err) {
    sendJson(res, 502, { error: String(err?.message || err) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`parlayclaw-relay listening on :${PORT}`);
});
