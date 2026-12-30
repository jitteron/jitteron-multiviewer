// The AI chat's way to Grok from a browser: xAI's API cannot be called from a web page
// (CORS), so the page posts here and this forwards the call. It is not an open proxy:
// only logged-in viewers (a live relay token), only xAI's chat, responses, models and
// speech (tts: the MCP tool speech_create) endpoints, and only the hosts in
// AI_PROXY_HOSTS (default api.x.ai). The key travels in
// the request's Authorization header and is never stored or logged. The desktop app
// calls xAI directly and never comes here.

const PATHS = new Set(["/chat/completions", "/responses", "/models", "/tts", "/tts/voices"]);
const GETS = new Set(["/models", "/tts/voices"]);
const DEFAULT_BASE = "https://api.x.ai/v1";

export function aiProxyHosts(env = process.env) {
  return new Set(
    String(env.AI_PROXY_HOSTS || "api.x.ai")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** The upstream URL for a request to /api/ai/<path>, or an error message. */
export function aiTarget(base, path, hosts) {
  if (!PATHS.has(path)) return { error: "unknown AI endpoint" };
  let u;
  try {
    u = new URL(String(base || DEFAULT_BASE).replace(/\/+$/, "") + path);
  } catch {
    return { error: "bad AI base URL" };
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return { error: "AI base URL must be plain https" };
  if (!hosts.has(u.hostname.toLowerCase())) return { error: `AI host ${u.hostname} is not allowed (AI_PROXY_HOSTS)` };
  return { url: u.toString() };
}

/**
 * Handle /api/ai/*. Returns false when the path is not ours.
 * authorize(req, url) says whether the caller holds a live relay token.
 */
export function attachAiProxy({ authorize, readBody, hosts = aiProxyHosts(), fetchImpl = globalThis.fetch, timeoutMs = 120_000 }) {
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith("/api/ai/")) return false;
    const send = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
      res.end(body);
    };
    if (!authorize(req, url)) return send(401, { error: { message: "Log in an account first: the AI goes through the relay of a logged-in viewer." } }), true;
    const path = url.pathname.slice("/api/ai".length);
    const target = aiTarget(req.headers["x-ai-base"], path, hosts);
    if (target.error) return send(400, { error: { message: target.error } }), true;
    const method = GETS.has(path) ? "GET" : "POST";
    if (req.method !== method) return send(405, { error: { message: `${path} takes ${method}` } }), true;
    // (speech comes back as sound)
    const headers = path === "/tts" ? {} : { Accept: "application/json" };
    if (req.headers.authorization) headers.Authorization = req.headers.authorization;
    if (req.headers["x-grok-conv-id"]) headers["x-grok-conv-id"] = String(req.headers["x-grok-conv-id"]).slice(0, 200);
    let body;
    if (method === "POST") {
      body = await readBody(req, 2 * 1024 * 1024);
      headers["Content-Type"] = "application/json";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const up = await fetchImpl(target.url, { method, headers, body, signal: controller.signal });
      const answer = path === "/tts" ? Buffer.from(await up.arrayBuffer()) : await up.text();
      res.writeHead(up.status, { "Content-Type": up.headers.get("content-type") || "application/json", "Cache-Control": "no-store" });
      res.end(answer);
    } catch (e) {
      send(502, { error: { message: controller.signal.aborted ? "AI request timed out" : `AI request failed: ${e.message}` } });
    } finally {
      clearTimeout(timer);
    }
    return true;
  };
}
