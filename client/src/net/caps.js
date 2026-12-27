// Capability (HTTP) access through the relay server, seed cap resolution and
// the EventQueueGet long-poll loop.
import { toXML, parseAny } from "./llsd.js";

/** "http(s)://host[:port]" for a cap that is just an origin (no path or query), else null. Same rule as the relay's. */
export function bareOrigin(cap) {
  try {
    const u = new URL(cap);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || (u.pathname !== "/" && u.pathname !== "")) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export const SEED_CAPS = [
  "EventQueueGet",
  "ViewerAsset",
  "GetTexture",
  "GetMesh",
  "GetMesh2",
  "SimulatorFeatures",
  "FetchInventory2",
  "FetchInventoryDescendents2",
  "FetchLib2",
  "FetchLibDescendents2",
  "UpdateAvatarAppearance",
  "ChatSessionRequest",
  "AgentPreferences",
  "AgentProfile",
  "GetDisplayNames",
  "MapLayer",
  "MapLayerGod",
  "ParcelPropertiesUpdate",
  "RemoteParcelRequest",
  "HomeLocation",
  "EnvironmentSettings",
  "ExtEnvironment",
  "ModifyMaterialParams",
  "RenderMaterials",
  "ObjectMedia",
  "SetDisplayName",
  "UploadAgentProfileImage",
  "UserInfo",
  "ViewerStats",
  "AttachmentResources",
  "GetObjectCost",
  "LandResources",
  "ProvisionVoiceAccountRequest",
  "UpdateAgentLanguage",
  "UpdateAgentInformation",
  // uploads: textures, notecard and script saves
  "NewFileAgentInventory",
  "UpdateNotecardAgentInventory",
  "UpdateScriptAgent",
  "UpdateScriptTask",
  // experiences (session/experiences.js)
  "GetExperienceInfo",
  "FindExperienceByName",
  "GetExperiences",
  "AgentExperiences",
  "GetAdminExperiences",
  "GetCreatorExperiences",
  "GroupExperiences",
  "ExperiencePreferences",
  "IsExperienceAdmin",
  "IsExperienceContributor",
  "UpdateExperience",
  "RegionExperiences",
  "GetMetadata",
];

const SOCKET_MAX_BODY = 1024 * 1024; // bigger uploads go over plain HTTP

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64 || "");
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Capability requests over the relay's /ws/caps WebSocket. A browser opens at
 * most 6 HTTP connections to the relay; each region's event-queue long poll
 * held one for up to 90 s, so with several regions texture and mesh
 * downloads waited behind idle polls. Requests on the socket use none.
 */
export class CapSocket {
  constructor(url, WebSocketImpl = globalThis.WebSocket) {
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.ready = null; // promise of an open socket (null when not connecting)
    this.pending = new Map(); // id -> { resolve, reject }
    this.nextId = 1;
    this.retryAt = 0; // after a failed connect, HTTP is used until then
  }

  /** Resolves to an open socket, or null (then the caller uses HTTP). */
  async open() {
    if (this.ws?.readyState === 1) return this.ws;
    if (Date.now() < this.retryAt || !this.WebSocketImpl) return null;
    if (!this.ready) {
      this.ready = new Promise((resolve) => {
        let ws;
        try {
          ws = new this.WebSocketImpl(this.url);
        } catch {
          return resolve(null);
        }
        const fail = () => {
          this.retryAt = Date.now() + 10_000;
          resolve(null);
        };
        ws.onopen = () => {
          this.ws = ws;
          resolve(ws);
        };
        ws.onerror = fail;
        ws.onclose = () => {
          if (this.ws === ws) this.ws = null;
          this.ready = null;
          fail();
          // requests in flight are lost: their callers see an error (event queues poll again)
          for (const p of this.pending.values()) p.reject(Object.assign(new Error("caps socket closed"), { status: 0 }));
          this.pending.clear();
        };
        ws.onmessage = (ev) => {
          let m;
          try {
            m = JSON.parse(ev.data);
          } catch {
            return;
          }
          const p = this.pending.get(m.id);
          if (!p) return;
          this.pending.delete(m.id);
          p.resolve({ status: m.status, headers: m.headers || {}, bytes: fromBase64(m.body64) });
        };
      }).finally(() => {
        if (!this.ws) this.ready = null;
      });
    }
    return this.ready;
  }

  /** Returns null when the socket can't be used (the caller falls back to HTTP). */
  async request(url, { method, headers, body, timeout, signal }) {
    if (body && body.length > SOCKET_MAX_BODY) return null;
    const ws = await this.open();
    if (!ws) return null;
    const id = this.nextId++;
    const msg = { id, url, method, headers, timeout, body64: body ? toBase64(body) : "" };
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        try {
          ws.send(JSON.stringify({ cancel: id }));
        } catch {}
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (r) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(r);
        },
        reject: (e) => {
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
      });
      ws.send(JSON.stringify(msg));
    });
  }

  close() {
    this.retryAt = Infinity;
    try {
      this.ws?.close();
    } catch {}
  }
}

export class CapsClient {
  constructor(token) {
    this.token = token;
    this.socket = token && typeof location !== "undefined" ? new CapSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/caps?token=${encodeURIComponent(token)}`) : null;
  }

  async request(url, opts = {}) {
    const { method = "POST", body, contentType = "application/llsd+xml", accept = "application/llsd+xml", timeout = 60000, signal } = opts;
    if (this.socket) {
      const headers = { accept };
      let bytes;
      if (body !== undefined && method !== "GET") {
        headers["content-type"] = contentType;
        const payload = contentType.includes("llsd+xml") && !(body instanceof Uint8Array) && typeof body !== "string" ? toXML(body) : body;
        bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload instanceof Uint8Array ? payload : null;
      }
      if (body === undefined || method === "GET" || bytes) {
        const r = await this.socket.request(url, { method, headers, body: bytes, timeout, signal });
        if (r) return { status: r.status, ok: r.status >= 200 && r.status < 300, bytes: r.bytes, contentType: r.headers["content-type"] || "" };
      }
    }
    return this.httpRequest(url, opts);
  }

  async httpRequest(url, { method = "POST", body, contentType = "application/llsd+xml", accept = "application/llsd+xml", timeout = 60000, signal } = {}) {
    const headers = {
      "X-Relay-Token": this.token,
      "X-Cap-URL": url,
      "X-Cap-Method": method,
      "X-Cap-Timeout": String(timeout),
      Accept: accept,
    };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = contentType;
      payload = contentType.includes("llsd+xml") && !(body instanceof Uint8Array) && typeof body !== "string" ? toXML(body) : body;
    }
    const res = await fetch("/api/cap", { method: "POST", headers, body: payload ?? "", signal });
    const buf = new Uint8Array(await res.arrayBuffer());
    // The relay answers 200 and reports the simulator's status in X-Cap-Status
    // (event-queue polls routinely end in 502, which would otherwise spam the console).
    const status = Number(res.headers.get("x-cap-status") || res.status);
    return { status, ok: status >= 200 && status < 300, bytes: buf, contentType: res.headers.get("content-type") || "" };
  }

  async llsd(url, body, opts = {}) {
    const r = await this.request(url, { ...opts, body });
    if (!r.ok) {
      const err = new Error(`cap ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return parseAny(r.bytes);
  }

  async get(url, opts = {}) {
    const r = await this.request(url, { ...opts, method: "GET" });
    if (!r.ok) {
      const err = new Error(`cap ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return parseAny(r.bytes);
  }

  /**
   * A land media URL the page can play. Audio (parcel music, audio media)
   * always plays straight from its host in the browser, never through the
   * relay: on an https:// page browsers upgrade an http:// stream to https://
   * themselves, and a station without HTTPS shows as an error in the sound panel.
   * `cors`: video frames go to the GPU (media textures), which needs CORS
   * headers most hosts don't send, so video goes through the relay.
   */
  mediaUrl(url, { cors = false } = {}) {
    if (!cors) return url;
    return `/api/stream?${new URLSearchParams({ url, token: this.token })}`;
  }

  /**
   * The relay URL for an asset. It never holds the session token, so it is the
   * same in every session and the browser's cache keeps working across logins.
   * Assets from a grid's asset server (a cap that is just an origin, like
   * Second Life's asset CDN) use the shared /asset route, which a CDN in front
   * of the relay can cache for everyone; per-session caps and bakes use /api/asset.
   */
  assetUrl(cap, param, id, range) {
    const origin = param === "bake" ? null : bareOrigin(cap);
    if (origin) {
      const q = new URLSearchParams({ src: origin });
      if (range) q.set("range", range);
      return `/asset/${param}/${id}.bin?${q}`;
    }
    const q = new URLSearchParams({ cap, param, id });
    if (range) q.set("range", range);
    return `/api/asset?${q}`;
  }

  /**
   * Download an asset (texture, mesh, animation, bake) through the relay's disk
   * cache. The result's `total` is the whole asset's size when the relay knows it.
   */
  async fetchAsset(cap, param, id, range) {
    const res = await fetch(this.assetUrl(cap, param, id, range), { headers: { "X-Relay-Token": this.token || "" } });
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.json()).error || "";
      } catch {}
      throw Object.assign(new Error(`HTTP ${res.status}${detail ? ` (${detail})` : ""}`), { status: res.status });
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    buf.total = Number(res.headers.get("X-Asset-Size")) || (range ? 0 : buf.length);
    return buf;
  }

  async resolveSeed(seedUrl, names = SEED_CAPS) {
    const caps = await this.llsd(seedUrl, names);
    return caps || {};
  }
}

const ASSET_TIMEOUT_MS = 45_000;

// Accept headers the desktop viewer sends for each asset type (as the relay does)
const ASSET_ACCEPT = { texture_id: "image/x-j2c", bake: "image/x-j2c", mesh_id: "application/vnd.ll.mesh", animatn_id: "*/*", material_id: "*/*", sound_id: "audio/ogg, */*" };

/**
 * Capabilities for the desktop app: straight to the simulator and asset CDN
 * with native HTTP, same results as the relay (status, ok, bytes).
 */
export class NativeCapsClient extends CapsClient {
  constructor(fetchFn) {
    super(null);
    this.fetchFn = fetchFn;
  }

  async request(url, { method = "POST", body, contentType = "application/llsd+xml", accept = "application/llsd+xml", timeout = 60000, signal } = {}) {
    const headers = { Accept: accept };
    let payload;
    if (body !== undefined && method !== "GET") {
      headers["Content-Type"] = contentType;
      payload = contentType.includes("llsd+xml") && !(body instanceof Uint8Array) && typeof body !== "string" ? toXML(body) : body;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(timeout, 120_000));
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const res = await this.fetchFn(url, { method, headers, body: payload, signal: ac.signal });
      const buf = new Uint8Array(await res.arrayBuffer());
      return { status: res.status, ok: res.ok, bytes: buf, contentType: res.headers.get("content-type") || "" };
    } catch (e) {
      if (signal?.aborted) throw e;
      // like the relay: a timeout or network failure is a 504 to the caller
      return { status: 504, ok: false, bytes: new Uint8Array(0), contentType: "" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** The app has no relay: media plays straight from its host. */
  mediaUrl(url) {
    return url;
  }

  async fetchAsset(cap, param, id, range) {
    const u = new URL(cap);
    if (param !== "bake") u.searchParams.set(param, id);
    const headers = { Accept: ASSET_ACCEPT[param] || "*/*" };
    if (range) headers.Range = `bytes=${range}`;
    // a download that never finishes would hold its slot in the queue for good
    // (raced too: an abort may not stop a body read already under way)
    const ac = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error(`no answer in ${ASSET_TIMEOUT_MS / 1000} s`)); // no status: retried (AssetManager.download)
      }, ASSET_TIMEOUT_MS);
    });
    const work = (async () => {
      const r = await this.fetchFn(u.toString(), { method: "GET", headers, signal: ac.signal });
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
      return [r, new Uint8Array(await r.arrayBuffer())];
    })();
    work.catch(() => {}); // after a timeout its own failure (the abort) goes nowhere
    let res, buf;
    try {
      [res, buf] = await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
    // "bytes a-b/total" on a 206; a 200 is the whole asset
    const total = res.status === 206 ? Number((res.headers.get("content-range") || "").split("/")[1]) || 0 : buf.length;
    // a server that ignores Range answers 200 with the whole asset
    if (range && res.status === 200) {
      const [a, b] = range.split("-").map(Number);
      buf = buf.slice(a, b + 1);
    }
    buf.total = total;
    return buf;
  }
}

/** Long-polls EventQueueGet and dispatches {message, body} events. */
export class EventQueue {
  constructor(caps, url, onEvent, onLog) {
    this.caps = caps;
    this.url = url;
    this.onEvent = onEvent;
    this.onLog = onLog || (() => {});
    this.ack = undefined;
    this.running = false;
    this.ctrl = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  async loop() {
    let failures = 0;
    while (this.running) {
      this.ctrl = new AbortController();
      try {
        const r = await this.caps.request(this.url, {
          body: { ack: this.ack, done: false },
          timeout: 90000,
          signal: this.ctrl.signal,
        });
        if (!this.running) break;
        if (r.status === 200) {
          failures = 0;
          const data = parseAny(r.bytes);
          if (data) {
            this.ack = data.id;
            for (const ev of data.events || []) {
              try {
                this.onEvent(ev.message, ev.body);
              } catch (e) {
                console.error("event", ev.message, e);
              }
            }
          }
        } else if (r.status === 502 || r.status === 504) {
          // no events within the poll window: poll again
          failures = 0;
        } else if (r.status === 404 || r.status === 410) {
          this.onLog("event queue closed by simulator");
          this.running = false;
          break;
        } else {
          failures++;
          await new Promise((res) => setTimeout(res, Math.min(10000, 500 * failures)));
        }
      } catch (e) {
        if (!this.running) break;
        failures++;
        await new Promise((res) => setTimeout(res, Math.min(10000, 500 * failures)));
      }
    }
  }

  stop() {
    this.running = false;
    try { this.ctrl?.abort(); } catch {}
    // Tell the sim we are done with this queue (best effort)
    this.caps.request(this.url, { body: { ack: this.ack, done: true }, timeout: 5000 }).catch(() => {});
  }
}
