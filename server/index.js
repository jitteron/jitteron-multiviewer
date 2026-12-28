// Jitteron Multiviewer — relay server.
//
// The browser runs the actual viewer (protocol, world state, rendering). This
// server only does what a browser cannot:
//   POST /api/login         XML-RPC login_to_simulator (no CORS on login servers)
//   GET  /api/login-config  { lockedGrid } when VIEWER_LOGIN_URI locks it to one grid
//   WS   /ws/udp            LLUDP circuits (browsers have no UDP)
//   POST /api/cap           Capability (HTTP) requests to sims (no CORS on caps)
//   GET  /asset/<param>/<id>.bin?src=<origin>   Assets from a grid's asset server
//                           (Second Life's asset CDN): the same URL for everyone and no
//                           token, so browsers and a CDN in front can cache them
//   GET  /api/asset         Assets through a per-session cap (bakes, OpenSim caps)
//   GET  /api/stream        Land media (parcel music and media URLs), piped with CORS
//   GET  /api/maptile       World map tiles for the 3D map (map servers send no CORS)
//   GET  /message_template.msg  protocol template downloaded from Firestorm
//   POST /mcp, PUT /mcp/upload/…, WS /ws/mcp   the MCP interface for AI agents,
//                           carried to the viewer page that answers it (mcp.js)
//   /api/ai/…               the AI chat's calls to Grok (xAI has no CORS), for
//                           logged-in viewers and xAI's hosts only (ai-proxy.js)
// Everything else is the built client from ../dist.
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loginToSimulator, GRIDS, LOCKED_GRID } from "./login.js";
import { attachUdpRelay, closeAllRelays } from "./relay.js";
import { attachCapSocket } from "./capsocket.js";
import { proxyStream } from "./stream.js";
import { proxyMapTile } from "./maptile.js";
import { assertUrlAllowed, safeFetch, initLoopbackAlias, initAllowHosts } from "./netguard.js";
import { attachMcp } from "./mcp.js";
import { attachAiProxy } from "./ai-proxy.js";
import { ensureTemplate, TEMPLATE_PATH, ensureCharacter, CHARACTER_DIR, CHARACTER_FILES } from "./fetch-template.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const DIST = process.env.STATIC_DIR || path.join(here, "..", "dist");
const CACHE_DIR = process.env.ASSET_CACHE_DIR || path.join(here, "data", "cache");
const CACHE_MAX_BYTES = Number(process.env.ASSET_CACHE_MAX_MB || 2048) * 1024 * 1024;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
const MCP_ENABLED = !/^(0|false|no|off)$/i.test(process.env.MCP_ENABLED || "true");

// ---------------------------------------------------------------------------
// Relay sessions: a token handed out on successful login. The UDP relay and the
// cap proxy only work for holders of a live token, so the server is not an
// open proxy for anonymous visitors.
// ---------------------------------------------------------------------------
const sessions = new Map(); // token -> { created, lastSeen, agent }

function newSession(agent) {
  const token = crypto.randomBytes(24).toString("base64url");
  sessions.set(token, { created: Date.now(), lastSeen: Date.now(), agent });
  return token;
}
function touchSession(token) {
  const s = token && sessions.get(token);
  if (!s) return false;
  if (Date.now() - s.lastSeen > SESSION_TTL_MS) {
    sessions.delete(token);
    return false;
  }
  s.lastSeen = Date.now();
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (now - s.lastSeen > SESSION_TTL_MS) sessions.delete(t);
}, 60_000).unref();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".msg": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

// The page shows text other people wrote (names, chat, object and profile text).
// The client escapes it; this policy is the second line: no inline script, no
// plugins, no framing. 'unsafe-eval': the texture decoder's WebAssembly glue
// (Emscripten embind) builds functions with new Function in its worker, and
// some browsers give a worker the page's policy. Media and pictures come from
// any http(s) host (parcel music, map tiles).
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data: https: http:",
  "media-src 'self' blob: data: https: http:",
  "connect-src 'self' ws: wss: https: http: blob: data:",
  "worker-src 'self' blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const PAGE_HEADERS = { "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" };

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

async function readBody(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("Body too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// Diagnostics reports from viewers opened with ?diag (devices we can't debug
// directly, like phones): kept as files next to the asset cache, newest 50.
const DIAG_DIR = path.join(path.dirname(CACHE_DIR), "diag");
// Anyone may send one (the device may not be logged in), so a few per address an hour.
const DIAG_PER_HOUR = 10;
const diagCounts = new Map(); // address -> times
async function saveDiagnostics(req, res) {
  const who = req.socket.remoteAddress || "";
  const now = Date.now();
  const recent = (diagCounts.get(who) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= DIAG_PER_HOUR) return sendJson(res, 429, { error: "too many reports" });
  recent.push(now);
  diagCounts.set(who, recent);
  if (diagCounts.size > 10_000) diagCounts.clear();
  const body = await readBody(req, 256 * 1024);
  let report;
  try {
    report = JSON.parse(body.toString());
  } catch {
    return sendJson(res, 400, { error: "not JSON" });
  }
  await fs.promises.mkdir(DIAG_DIR, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  await fs.promises.writeFile(path.join(DIAG_DIR, name), JSON.stringify(report, null, 1));
  const files = (await fs.promises.readdir(DIAG_DIR)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 50))) await fs.promises.rm(path.join(DIAG_DIR, f), { force: true });
  // the sender wrote it: no line breaks or control characters in our log
  const ua = String(report?.ua || "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, 80);
  console.log(`[diag] ${name} ${ua} errors=${Array.isArray(report?.errors) ? report.errors.length : 0}`);
  return sendJson(res, 200, { ok: true });
}

function tokenFrom(req, url) {
  return req.headers["x-relay-token"] || url.searchParams.get("token");
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const root = path.resolve(DIST);
  const file = path.resolve(path.join(root, rel));
  // inside dist itself, not a sibling folder whose name starts the same (dist2/…)
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  let target = file;
  try {
    const st = await fsp.stat(target);
    if (st.isDirectory()) target = path.join(target, "index.html");
  } catch {
    target = path.join(DIST, "index.html"); // SPA fallback
  }
  try {
    const st = await fsp.stat(target);
    const ext = path.extname(target);
    const immutable = target.includes(`${path.sep}assets${path.sep}`);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      ...(ext === ".html" ? PAGE_HEADERS : { "X-Content-Type-Options": "nosniff" }),
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Client not built. Run `npm run build`.");
  }
}

// ---------------------------------------------------------------------------
// Capability proxy
// ---------------------------------------------------------------------------
const PASS_REQ_HEADERS = ["content-type", "accept", "range"];
const PASS_RES_HEADERS = ["content-type", "content-range", "content-length"];

async function proxyCap(req, res, url) {
  const target = req.headers["x-cap-url"] || url.searchParams.get("url");
  const method = String(req.headers["x-cap-method"] || req.method).toUpperCase();
  if (!target) return sendJson(res, 400, { error: "missing cap url" });
  if (!["GET", "POST", "PUT", "DELETE", "PATCH"].includes(method)) return sendJson(res, 400, { error: "bad method" });
  try {
    await assertUrlAllowed(target);
  } catch (e) {
    return sendJson(res, 403, { error: e.message });
  }
  const headers = {};
  for (const h of PASS_REQ_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  const body = method === "GET" || method === "DELETE" ? undefined : await readBody(req);
  const ac = new AbortController();
  req.on("close", () => { if (!res.writableEnded) ac.abort(); });
  const r = await callCap({ target, method, headers, body, timeout: Number(req.headers["x-cap-timeout"] || 90_000), signal: ac.signal });
  if (r.aborted) return res.destroy();
  const out = { "Cache-Control": "no-store", "X-Cap-Status": String(r.status), "Content-Length": r.body.length };
  for (const [h, v] of Object.entries(r.headers)) if (h !== "content-length") out[h] = v;
  // Always 200 to the browser; the real status travels in X-Cap-Status.
  res.writeHead(200, out);
  res.end(r.body);
}

/**
 * One capability request to the simulator (or any allowed cap URL), for
 * /api/cap and the /ws/caps socket. Resolves to { status, headers, body };
 * failures and timeouts come back as status 504 (403 for a refused URL),
 * a request cancelled by the client as { aborted: true }.
 */
async function callCap({ target, method = "POST", headers = {}, body, timeout = 90_000, signal }) {
  try {
    await assertUrlAllowed(target);
  } catch (e) {
    return { status: 403, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ error: e.message })) };
  }
  // Event queue polls are long-polls (~30s on SL); keep a generous timeout.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.min(timeout || 90_000, 120_000));
  const onAbort = () => ac.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    // safeFetch checks every redirect hop and the address it connects to, not just this URL
    const upstream = await safeFetch(target, { method, headers: { ...headers, "User-Agent": "Jitteron Multiviewer" }, body, signal: ac.signal });
    const out = {};
    for (const h of PASS_RES_HEADERS) {
      const v = upstream.headers.get(h);
      if (v) out[h] = v;
    }
    return { status: upstream.status, headers: out, body: Buffer.from(await upstream.arrayBuffer()) };
  } catch (e) {
    if (signal?.aborted) return { aborted: true };
    return { status: 504, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ error: e.name === "AbortError" ? "timeout" : e.message })) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// Asset proxy with disk cache (textures and meshes are immutable by UUID)
// ---------------------------------------------------------------------------
// param -> cache folder. "bake" fetches the cap URL as-is (appearance service bakes).
const ASSET_KINDS = { texture_id: "texture", mesh_id: "mesh", animatn_id: "animation", material_id: "material", settings_id: "settings", sound_id: "sound", bake: "texture" };
// Accept headers the desktop viewer sends for each asset type
const ASSET_ACCEPT = { texture_id: "image/x-j2c", bake: "image/x-j2c", mesh_id: "application/vnd.ll.mesh", animatn_id: "*/*", material_id: "*/*", settings_id: "*/*", sound_id: "audio/ogg, */*" };
const inflightAssets = new Map();
let cacheBytes = 0;

async function initCache() {
  try {
    await scanCache();
  } catch (e) {
    // e.g. a mounted volume the process can't write to: run without the disk cache
    console.warn(`[cache] ${CACHE_DIR} is not usable (${e.code || e.message}); assets will not be cached on disk`);
  }
}

async function scanCache() {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  for (const kind of new Set(Object.values(ASSET_KINDS))) {
    const dir = path.join(CACHE_DIR, kind);
    await fsp.mkdir(dir, { recursive: true });
    for (const f of await fsp.readdir(dir)) {
      try { cacheBytes += (await fsp.stat(path.join(dir, f))).size; } catch {}
    }
  }
}

async function pruneCache() {
  if (cacheBytes <= CACHE_MAX_BYTES) return;
  const files = [];
  for (const kind of new Set(Object.values(ASSET_KINDS))) {
    const dir = path.join(CACHE_DIR, kind);
    for (const f of await fsp.readdir(dir)) {
      const p = path.join(dir, f);
      try { const st = await fsp.stat(p); files.push({ p, size: st.size, t: st.atimeMs }); } catch {}
    }
  }
  files.sort((a, b) => a.t - b.t);
  for (const f of files) {
    if (cacheBytes <= CACHE_MAX_BYTES * 0.8) break;
    try { await fsp.unlink(f.p); cacheBytes -= f.size; } catch {}
  }
}

// Asset servers the shared /asset route fetches from. An asset is the same for
// everyone, so its response can be cached by browsers and by a CDN in front of
// this server; the route needs no token. To keep it from being a proxy to
// anywhere, it only reaches these origins (Second Life's asset CDNs, plus
// ASSET_ORIGINS), and origins a logged-in session used as its asset cap. It
// only ever requests "<origin>/?<param>=<uuid>".
const assetOrigins = new Set([
  "http://asset-cdn.glb.agni.lindenlab.com",
  "http://asset-cdn.glb.aditi.lindenlab.com",
  ...(process.env.ASSET_ORIGINS || "").split(",").map((s) => bareOrigin(s.trim())).filter(Boolean),
]);
const MAX_ASSET_ORIGINS = 64;

/** "http(s)://host[:port]" for a cap that is just an origin (no path or query), else null. */
export function bareOrigin(cap) {
  try {
    const u = new URL(cap);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || (u.pathname !== "/" && u.pathname !== "")) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** The shared route: GET /asset/<param>/<id>.bin?src=<origin>[&range=a-b] */
async function sharedAsset(req, res, url, m) {
  const [, param, id] = m;
  const origin = bareOrigin(url.searchParams.get("src") || "");
  if (!origin || param === "bake" || !ASSET_KINDS[param]) return sendJson(res, 400, { error: "bad asset request" });
  if (!assetOrigins.has(origin)) {
    // learnt from a logged-in viewer whose grid serves assets from there
    if (!touchSession(tokenFrom(req, url))) return sendJson(res, 403, { error: "unknown asset server" });
    if (assetOrigins.size >= MAX_ASSET_ORIGINS) return sendJson(res, 403, { error: "too many asset servers" });
    try {
      await assertUrlAllowed(origin);
    } catch (e) {
      return sendJson(res, 403, { error: e.message });
    }
    assetOrigins.add(origin);
  }
  return proxyAsset(req, res, { cap: origin, param, id, range: url.searchParams.get("range"), shared: true });
}

/** Byte counts of whole assets, learnt from ranged downloads (a file next to the cached parts). */
const sizeFile = (kind, id) => path.join(CACHE_DIR, kind, `${id}.size`);

async function proxyAsset(req, res, { cap, param = "texture_id", id = "", range = null, shared = false }) {
  id = id.toLowerCase();
  const kind = ASSET_KINDS[param];
  if (!cap || !kind || !/^[0-9a-f-]{36}$/.test(id)) return sendJson(res, 400, { error: "bad asset request" });
  // Optional byte range "start-end" (inclusive), as the desktop viewer uses for mesh and textures
  let start = 0, endIncl = -1;
  if (range) {
    const m = range.match(/^(\d+)-(\d+)$/);
    if (!m || Number(m[2]) < Number(m[1]) || Number(m[2]) - Number(m[1]) > 64 * 1024 * 1024) return sendJson(res, 400, { error: "bad range" });
    start = Number(m[1]);
    endIncl = Number(m[2]);
  }
  const file = path.join(CACHE_DIR, kind, range ? `${id}.${start}-${endIncl}` : id);
  // Assets never change (a new texture gets a new UUID): cache them for a year.
  // Shared ones anywhere (a CDN too); per-session ones only in the browser.
  const send = ({ buf, total }) => {
    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": buf.length,
      "Cache-Control": `${shared ? "public" : "private"}, max-age=31536000, immutable`,
    };
    // the whole asset's size, so the viewer can decide how much more of a texture to fetch
    if (total) headers["X-Asset-Size"] = String(total);
    res.writeHead(200, headers);
    res.end(buf);
  };
  try {
    const buf = await fsp.readFile(file);
    const total = range ? Number(await fsp.readFile(sizeFile(kind, id), "utf8").catch(() => "")) || 0 : buf.length;
    return send({ buf, total });
  } catch {}
  // a range of an asset cached whole: serve it from there instead of fetching (and caching) it again
  if (range) {
    try {
      const whole = await fsp.readFile(path.join(CACHE_DIR, kind, id));
      if (start < whole.length) return send({ buf: whole.subarray(start, endIncl + 1), total: whole.length });
    } catch {}
  }
  try {
    await assertUrlAllowed(cap);
  } catch (e) {
    return sendJson(res, 403, { error: e.message });
  }
  let p = inflightAssets.get(file);
  if (!p) {
    p = (async () => {
      const u = new URL(cap);
      if (param !== "bake") u.searchParams.set(param, id);
      const headers = { "User-Agent": "Jitteron Multiviewer", Accept: ASSET_ACCEPT[param] || "*/*" };
      if (range) headers.Range = `bytes=${start}-${endIncl}`;
      const r = await safeFetch(u.toString(), { headers, signal: AbortSignal.timeout(90_000) });
      if (!r.ok) throw Object.assign(new Error(`upstream ${r.status}`), { status: r.status });
      let buf = Buffer.from(await r.arrayBuffer());
      // Never keep a short read: it would be served from the cache forever.
      const declared = Number(r.headers.get("content-length"));
      if (declared && !r.headers.get("content-encoding") && buf.length < declared) throw Object.assign(new Error(`short read ${buf.length}/${declared}`), { status: 502 });
      // "bytes a-b/total" on a 206; a 200 is the whole asset
      let total = r.status === 206 ? Number((r.headers.get("content-range") || "").split("/")[1]) || 0 : buf.length;
      // A server that ignores Range answers 200 with the whole asset: slice it here.
      if (range && r.status === 200) buf = buf.subarray(start, endIncl + 1);
      if (buf.length) {
        await fsp.writeFile(file, buf).catch(() => {});
        if (range && total) await fsp.writeFile(sizeFile(kind, id), String(total)).catch(() => {});
        cacheBytes += buf.length;
        pruneCache().catch(() => {});
      }
      return { buf, total };
    })().finally(() => inflightAssets.delete(file));
    inflightAssets.set(file, p);
  }
  try {
    send(await p);
  } catch (e) {
    sendJson(res, e.status === 404 ? 404 : e.status === 416 ? 416 : 502, { error: e.message });
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const aiProxy = attachAiProxy({ authorize: (req, url) => touchSession(tokenFrom(req, url)), readBody });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  // Nothing is cached unless a route says so (assets, the built client): a CDN
  // in front would otherwise keep responses without the header, like live streams.
  res.setHeader("Cache-Control", "no-store");
  try {
    if (url.pathname === "/health" || url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, sessions: sessions.size });
    }
    if (await mcp.handle(req, res, url, readBody)) return;
    if (await aiProxy(req, res, url)) return;
    if (url.pathname === "/api/grids") return sendJson(res, 200, GRIDS);
    if (url.pathname === "/api/login-config") return sendJson(res, 200, { lockedGrid: LOCKED_GRID ? { name: LOCKED_GRID.name } : null });
    if (url.pathname === "/api/diag" && req.method === "POST") return saveDiagnostics(req, res);
    if (url.pathname === "/message_template.msg") {
      const buf = await fsp.readFile(TEMPLATE_PATH);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600", "Content-Length": buf.length });
      return res.end(buf);
    }
    if (url.pathname.startsWith("/character/")) {
      const name = url.pathname.slice("/character/".length);
      if (!CHARACTER_FILES.includes(name) && name !== "attachment_points.json" && name !== "visual_params.json") return sendJson(res, 404, { error: "unknown file" });
      const buf = await fsp.readFile(path.join(CHARACTER_DIR, name));
      res.writeHead(200, { "Content-Type": name.endsWith(".json") ? "application/json" : name.endsWith(".xml") ? "text/xml" : "application/octet-stream", "Cache-Control": "public, max-age=86400", "Content-Length": buf.length });
      return res.end(buf);
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}");
      if (!body.username || !body.password) return sendJson(res, 400, { error: "username and password required" });
      try {
        const result = await loginToSimulator(body);
        if (String(result.login) === "true") {
          result.relayToken = newSession(`${result._first} ${result._last}`);
        }
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 502, { login: "false", reason: "proxy", message: e.message });
      }
    }
    if (url.pathname === "/api/cap") {
      if (!touchSession(tokenFrom(req, url))) return sendJson(res, 401, { error: "not logged in" });
      return await proxyCap(req, res, url);
    }
    const shared = url.pathname.match(/^\/asset\/([a-z_]+)\/([0-9a-f-]{36})\.bin$/);
    if (shared && (req.method === "GET" || req.method === "HEAD")) return await sharedAsset(req, res, url, shared);
    if (url.pathname === "/api/asset") {
      if (!touchSession(tokenFrom(req, url))) return sendJson(res, 401, { error: "not logged in" });
      const q = url.searchParams;
      return await proxyAsset(req, res, { cap: q.get("cap"), param: q.get("param") || "texture_id", id: q.get("id") || "", range: q.get("range") });
    }
    if (url.pathname === "/api/stream" && (req.method === "GET" || req.method === "HEAD")) {
      const token = tokenFrom(req, url);
      if (!touchSession(token)) return sendJson(res, 401, { error: "not logged in" });
      return await proxyStream(req, res, url, token);
    }
    if (url.pathname === "/api/maptile" && req.method === "GET") {
      if (!touchSession(tokenFrom(req, url))) return sendJson(res, 401, { error: "not logged in" });
      return await proxyMapTile(req, res, url);
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      sessions.delete(tokenFrom(req, url));
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET" || req.method === "HEAD") return await serveStatic(req, res, url);
    res.writeHead(405).end();
  } catch (e) {
    console.error("[http]", req.method, url.pathname, e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
  }
});

const mcp = attachMcp(server, { enabled: MCP_ENABLED });
attachUdpRelay(server, { path: "/ws/udp", authorize: (t) => touchSession(t) });
attachCapSocket(server, { path: "/ws/caps", authorize: (t) => touchSession(t), callCap });

await initCache();
await ensureTemplate().catch((e) => console.error("[template]", e.message));
await ensureCharacter().catch((e) => console.error("[character]", e.message));
await initLoopbackAlias().catch((e) => console.warn(`[relay] LOOPBACK_ALIAS: ${e.message}`));
await initAllowHosts().catch((e) => console.warn(`[relay] RELAY_ALLOW_HOSTS: ${e.message}`));
server.listen(PORT, HOST, () => console.log(`[viewer] listening on http://${HOST}:${PORT}`));

// docker stop sends SIGTERM: log out viewers still in world, then exit (node as PID 1 would otherwise ignore it)
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, () => {
    console.log(`[viewer] ${sig}: shutting down`);
    closeAllRelays();
    server.close();
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
