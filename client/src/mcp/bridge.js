// The MCP interface in the page (docs/mcp.md). The tools need the accounts,
// and the accounts live here, so the page answers every MCP request. What is
// in front of it only carries them:
//
//   in a browser    the relay server: the page holds a WebSocket to /ws/mcp and
//                   registers its token; agents POST to <relay>/mcp (server/mcp.js)
//                   (and PUT uploads to, and GET files from, URLs under it)
//   desktop app     the app listens on 127.0.0.1:<port> and passes requests in
//                   as "mcp-request" events; the page answers with mcp_reply
//                   (src-tauri/src/mcp.rs)
//
// The token is made here once and kept with the settings. It starts only when
// at least one account has MCP switched on.
import { IS_TAURI, invoke } from "../net/platform.js";
import { handleBody } from "./rpc.js";
import { Uploads, UploadError } from "./uploads.js";
import { Files } from "./files.js";

export const DEFAULT_PORT = 8082;

export function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(30));
  return "jmv_" + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The route in upload URLs: the same hash the relay makes (server/mcp.js routeOf). */
export async function routeOf(token) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`route:${token}`)));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function bytesToB64(b) {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A request from the relay or the desktop app, as handle() takes it. */
function requestOf(m) {
  if (m.kind === "upload") return { kind: "upload", upload: m.upload, data: b64ToBytes(m.data64) };
  if (m.kind === "file") return { kind: "file", file: m.file };
  return { kind: "rpc", body: m.body };
}

function b64ToBytes(s) {
  const bin = atob(s || "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class McpService {
  /**
   * @param viewer        what the tools act through (tools.js: sessions(), graphicsSession(), …)
   * @param settings      the app's settings: mcpToken and mcpPort are kept there
   * @param saveSettings  () => void
   * @param onChange      () => void: the status changed
   */
  constructor({ viewer, settings, saveSettings, onChange = () => {} }) {
    this.viewer = viewer;
    this.settings = settings;
    this.saveSettings = saveSettings;
    this.onChange = onChange;
    this.state = "off"; // off | starting | on | error
    this.error = "";
    this.route = null;
    this.ws = null;
    this.retry = null;
    this.unlisten = null;
    this.wanted = false;
    this.served = 0; // requests answered, for the panel
    this.lastCall = null; // { tool, at }
    this.counts = new Map();
    this.uploads = new Uploads({ base: () => `${this.baseUrl()}/upload/${this.route}` });
    this.files = new Files({ base: () => `${this.baseUrl()}/file/${this.route}` });
    if (!settings.mcpToken) {
      settings.mcpToken = newToken();
      saveSettings();
    }
  }

  get token() {
    return this.settings.mcpToken;
  }

  get port() {
    const p = Number(this.settings.mcpPort) || DEFAULT_PORT;
    return p >= 1024 && p <= 65535 ? p : DEFAULT_PORT;
  }

  /** The address agents connect to. */
  baseUrl() {
    return IS_TAURI ? `http://127.0.0.1:${this.port}/mcp` : `${location.origin}/mcp`;
  }

  setState(state, error = "") {
    this.state = state;
    this.error = error;
    this.onChange();
  }

  /** On while any account has MCP switched on. */
  sync() {
    const want = this.viewer.sessions().some((s) => s.account.mcp);
    const first = !this.synced;
    this.synced = true;
    if (want && !this.wanted) this.start();
    // (the desktop app's listener outlives a reload of the page: stop one left running)
    else if (!want && (this.wanted || (first && IS_TAURI))) this.stop();
  }

  async restart() {
    this.stop();
    this.sync();
  }

  newToken() {
    this.settings.mcpToken = newToken();
    this.saveSettings();
    return this.restart();
  }

  async start() {
    this.wanted = true;
    this.setState("starting");
    this.route = await routeOf(this.token);
    if (IS_TAURI) return this.startNative();
    this.connect();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retry);
    this.retry = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = null;
      ws.close();
    }
    if (IS_TAURI) {
      this.unlisten?.();
      this.unlisten = null;
      invoke("mcp_stop").catch(() => {});
    }
    this.setState("off");
  }

  // ---- in a browser: the relay ----------------------------------------------
  connect() {
    if (!this.wanted) return;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/mcp`);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "register", token: this.token }));
    ws.onmessage = async (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.type === "registered") {
        this.route = m.route;
        return this.setState("on");
      }
      if (m.type === "replaced") {
        this.wanted = false;
        return this.setState("error", "The multiviewer was opened again in another tab or window, which answers agents now.");
      }
      if (m.type !== "req") return;
      const { bytes, ...r } = await this.handle(requestOf(m));
      // (a file goes as base64: the messages are JSON)
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "res", id: m.id, ...r, ...(bytes ? { body64: bytesToB64(bytes) } : {}) }));
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.wanted) return;
      this.setState("error", ev.code === 1006 || ev.code === 1000 ? "Not connected to the relay server; trying again…" : `The relay closed the connection (${ev.reason || ev.code}); trying again…`);
      this.retry = setTimeout(() => this.connect(), 5000);
    };
  }

  // ---- the desktop app: its own listener ---------------------------------------
  async startNative() {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      this.unlisten?.();
      this.unlisten = await listen("mcp-request", async (ev) => {
        const m = ev.payload || {};
        const r = await this.handle(requestOf(m));
        const body = r.bytes || new TextEncoder().encode(r.body || "");
        invoke("mcp_reply", body, { headers: { "x-mcp-id": String(m.id), "x-mcp-status": String(r.status), "x-mcp-type": r.contentType || "application/json" } }).catch((e) => console.warn("[mcp] reply", e));
      });
      await invoke("mcp_start", { token: this.token, port: this.port, route: this.route });
      if (this.wanted) this.setState("on");
    } catch (e) {
      this.setState("error", String(e?.message || e));
    }
  }

  // ---- answering ---------------------------------------------------------------------
  limiter() {
    // at most `max` of `what` in `windowMs` (a minute unless said)
    return (what, max, windowMs = 60_000) => {
      const now = Date.now();
      what = `${what}/${windowMs}`;
      const list = (this.counts.get(what) || []).filter((t) => now - t < windowMs);
      if (list.length >= max) return false;
      list.push(now);
      this.counts.set(what, list);
      return true;
    };
  }

  /** One request -> { status, contentType, body }, or with `bytes` in place of the body for a file */
  async handle(req) {
    this.served++;
    try {
      if (req.kind === "upload") {
        try {
          const v = await this.uploads.receive(req.upload, req.data);
          return json(v.state === "failed" ? 422 : 200, { ok: v.state !== "failed", ...v });
        } catch (e) {
          if (e instanceof UploadError) return json(e.status, { ok: false, error: e.message });
          throw e;
        }
      }
      if (req.kind === "file") {
        const f = this.files.get(req.file);
        return f ? { status: 200, contentType: f.type, bytes: f.bytes } : json(404, { ok: false, error: "There is no such file, or it has lapsed (they last 30 minutes): make it again." });
      }
      const ctx = { viewer: this.viewer, uploads: this.uploads, files: this.files, limit: this.limiter() };
      try {
        const m = JSON.parse(req.body);
        const one = Array.isArray(m) ? m[0] : m;
        if (one?.method === "tools/call") {
          this.lastCall = { tool: one.params?.name, at: Date.now() };
          this.onChange();
        }
      } catch {}
      const out = await handleBody(req.body, ctx);
      return out.body === undefined ? { status: out.status, contentType: "application/json", body: "" } : json(out.status, out.body);
    } catch (e) {
      console.error("[mcp]", e);
      return json(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: `The viewer failed: ${e.message}` } });
    }
  }

  /** What the settings panel shows. */
  describe() {
    const url = this.baseUrl();
    return {
      state: this.state,
      error: this.error,
      url,
      token: this.token,
      claudeCode: `claude mcp add --transport http jitteron-multiviewer ${url} --header "Authorization: Bearer ${this.token}"`,
      json: JSON.stringify({ mcpServers: { "jitteron-multiviewer": { type: "http", url, headers: { Authorization: `Bearer ${this.token}` } } } }, null, 2),
      lastCall: this.lastCall,
    };
  }
}

function json(status, obj) {
  return { status, contentType: "application/json", body: JSON.stringify(obj) };
}
