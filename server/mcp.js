// The MCP endpoint of the relay (docs/mcp.md). The tools run in the viewer
// page, where the accounts are; this only carries requests to it.
//
//   WS   /ws/mcp                 the page: { type: "register", token } once, then answers
//   POST /mcp                    the Model Context Protocol, Bearer <the page's token>
//   PUT  /mcp/upload/<route>/<id>  a file for an upload begun with upload_begin
//   GET  /mcp/file/<route>/<id>    a file the page made for the agent (speech_create with output "file")
//   GET  /mcp                    what this is (no token needed)
//
// Every page that has MCP on makes its own random token and registers it, so
// one relay serves any number of users: a request goes to the page whose token
// it carries, and nobody else's. Upload URLs carry a route (a hash of the
// token, not the token) and a random id the page checks.
//
// Page <- relay:  { type: "req", id, kind: "rpc", body }
//                 { type: "req", id, kind: "upload", upload, data64 }
//                 { type: "req", id, kind: "file", file }
// Page -> relay:  { type: "res", id, status, contentType, body }   (a file: body64 in place of body)
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

const MAX_RPC = 8 * 1024 * 1024;
const TIMEOUT_MS = 180_000; // a picture with graphics to turn on, or an upload, takes a while

export const routeOf = (token) => crypto.createHash("sha256").update(`route:${token}`).digest("hex").slice(0, 32);
const keyOf = (token) => crypto.createHash("sha256").update(`token:${token}`).digest("hex");

export function info(base) {
  return {
    name: "Jitteron Multiviewer: MCP interface",
    what: "A Model Context Protocol server: AI agents drive the Second Life accounts a user has logged in to this multiviewer and switched MCP on for. The tools run in the user's viewer page; connect with the token the page shows (Settings → AI agents) as a Bearer token.",
    url: `${base}/mcp`,
    transport: "streamable-http",
  };
}

export function attachMcp(server, { enabled = true, path = "/ws/mcp", log = console } = {}) {
  const pages = new Map(); // key(token) -> page
  const routes = new Map(); // route -> page
  const wss = new WebSocketServer({ noServer: true, maxPayload: 0 }); // no limit: uploads have no size cap
  let nextId = 1;

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== path) return;
    if (!enabled) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    let page = null;
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m.type === "register") {
        const token = String(m.token || "");
        if (token.length < 32 || token.length > 200) return ws.close(4000, "token too short");
        if (page) drop(page);
        const key = keyOf(token);
        const old = pages.get(key);
        if (old) {
          // the same viewer opened again (a reload, another tab): the newest answers
          old.ws.send(JSON.stringify({ type: "replaced" }));
          drop(old);
          old.ws.close(4001, "replaced");
        }
        page = { ws, key, route: routeOf(token), pending: new Map() };
        pages.set(key, page);
        routes.set(page.route, page);
        ws.send(JSON.stringify({ type: "registered", route: page.route }));
        return;
      }
      if (m.type === "res" && page) {
        const p = page.pending.get(m.id);
        if (!p) return;
        page.pending.delete(m.id);
        clearTimeout(p.timer);
        p.resolve({ status: Number(m.status) || 200, contentType: m.contentType || "application/json", body: typeof m.body64 === "string" ? Buffer.from(m.body64, "base64") : typeof m.body === "string" ? m.body : "" });
      }
    });
    const close = () => page && drop(page);
    ws.on("close", close);
    ws.on("error", close);
  });

  function drop(p) {
    if (pages.get(p.key) === p) pages.delete(p.key);
    if (routes.get(p.route) === p) routes.delete(p.route);
    for (const x of p.pending.values()) {
      clearTimeout(x.timer);
      x.resolve({ status: 503, contentType: "application/json", body: JSON.stringify(rpcError("The multiviewer page closed while it worked on this.")) });
    }
    p.pending.clear();
  }

  function ask(p, msg) {
    return new Promise((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        p.pending.delete(id);
        resolve({ status: 504, contentType: "application/json", body: JSON.stringify(rpcError("The multiviewer page did not answer in time.")) });
      }, TIMEOUT_MS);
      p.pending.set(id, { resolve, timer });
      p.ws.send(JSON.stringify({ type: "req", id, ...msg }));
    });
  }

  /** The HTTP side: true when it answered the request. */
  async function handle(req, res, url, readBody) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (p !== "/mcp" && !p.startsWith("/mcp/")) return false;
    const base = publicBase(req);
    if (!enabled) return send(res, 404, { error: "MCP is switched off on this relay (MCP_ENABLED=false)." }), true;
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors({ "Access-Control-Allow-Methods": "GET, POST, PUT", "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id" }));
      return res.end(), true;
    }
    if (p === "/mcp") {
      const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "")?.[1]?.trim() || "";
      if (req.method === "GET" && !token && !/text\/event-stream/.test(req.headers.accept || "")) return send(res, 200, info(base)), true;
      if (req.method !== "POST") {
        res.writeHead(405, cors({ Allow: "POST", "Content-Type": "text/plain" }));
        return res.end("This endpoint takes POST (JSON-RPC)."), true;
      }
      if (!token) return unauthorized(res, "Connect with the token the multiviewer shows (Settings → AI agents) as a Bearer token."), true;
      const page = pages.get(keyOf(token));
      if (!page) return unauthorized(res, "No multiviewer page with this token is open. Open the multiviewer (with MCP on for an account) and check the token in Settings → AI agents."), true;
      let body;
      try {
        body = (await readBody(req, MAX_RPC)).toString("utf8");
      } catch {
        return send(res, 413, rpcError("The request is too large.")), true;
      }
      const r = await ask(page, { kind: "rpc", body });
      return reply(res, r), true;
    }
    const m = p.match(/^\/mcp\/upload\/([0-9a-f]{32})\/([0-9a-f]{48})$/);
    if (m) {
      if (req.method !== "PUT" && req.method !== "POST") return send(res, 405, { ok: false, error: "Send the file with PUT or POST." }), true;
      const page = routes.get(m[1]);
      if (!page) return send(res, 404, { ok: false, error: "The multiviewer page this upload belongs to is not open." }), true;
      const data = await readBody(req, Infinity);
      const r = await ask(page, { kind: "upload", upload: m[2], data64: data.toString("base64") });
      return reply(res, r), true;
    }
    const f = p.match(/^\/mcp\/file\/([0-9a-f]{32})\/([0-9a-f]{48})$/);
    if (f) {
      if (req.method !== "GET") return send(res, 405, { ok: false, error: "Fetch the file with GET." }), true;
      const page = routes.get(f[1]);
      if (!page) return send(res, 404, { ok: false, error: "The multiviewer page this file belongs to is not open." }), true;
      return reply(res, await ask(page, { kind: "file", file: f[2] })), true;
    }
    if (p === "/mcp/info") return send(res, 200, info(base)), true;
    return send(res, 404, { error: "not found" }), true;
  }

  return { handle, wss, pages };
}

function rpcError(message, code = -32001) {
  return { jsonrpc: "2.0", id: null, error: { code, message } };
}

function cors(h = {}) {
  return { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "WWW-Authenticate", ...h };
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, cors({ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" }));
  res.end(body);
}

function reply(res, r) {
  if (r.status === 202 || !r.body.length) {
    res.writeHead(r.status, cors());
    return res.end();
  }
  res.writeHead(r.status, cors({ "Content-Type": r.contentType, "Content-Length": Buffer.byteLength(r.body), "Cache-Control": "no-store" }));
  res.end(r.body);
}

function unauthorized(res, why) {
  const body = JSON.stringify(rpcError(why));
  res.writeHead(401, cors({ "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="jitteron-multiviewer"', "Content-Length": Buffer.byteLength(body) }));
  res.end(body);
}

/** The address a client reached the relay at (a proxy in front passes the host and scheme on). */
export function publicBase(req) {
  if (process.env.MCP_PUBLIC_URL) return process.env.MCP_PUBLIC_URL.replace(/\/+$/, "").replace(/\/mcp$/, "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost").split(",")[0].trim();
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (req.socket?.encrypted ? "https" : "http");
  return `${proto === "https" ? "https" : "http"}://${/^[a-z0-9.\-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(host) ? host : "localhost"}`;
}
