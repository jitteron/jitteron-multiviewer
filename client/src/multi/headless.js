// What the tool windows need from a renderer, for accounts without one, kept
// small: the attachment points' names (not the whole system avatar), and a
// texture preview that decodes in one worker, stopped again once it is idle.

// attachment_points.json, shared by every account and loaded when first needed
let attachPoints = null;
export const headlessCharacter = {
  attachPoints: null,
  load() {
    attachPoints ||= fetch("/character/attachment_points.json")
      .then((r) => {
        if (!r.ok) throw new Error(`attachment_points.json: HTTP ${r.status}`);
        return r.json();
      })
      .then((pts) => (headlessCharacter.attachPoints = pts))
      .catch((e) => {
        attachPoints = null;
        console.warn("[character]", e.message);
        throw e;
      });
    return attachPoints;
  },
};

const IDLE_MS = 30_000; // the decoder worker (with its JPEG 2000 decoders) stops this long after the last preview

/**
 * Texture previews without a renderer, with the part of the AssetManager
 * interface the inventory uses: `texture(uuid, { onReady })` returns an entry
 * whose `pixels` (RGBA, bottom-up), `width` and `height` are set once decoded.
 * Nothing is cached: the relay (or the browser) caches the download, and the
 * pixels belong to the preview.
 */
export class HeadlessTextures {
  /** @param agent  the account's agent; @param maxSize  longest side to decode at */
  constructor(agent, maxSize = () => 1024) {
    this.agent = agent;
    this.maxSize = maxSize;
    this.worker = null;
    this.jobs = new Map(); // id -> { resolve, reject }
    this.nextId = 1;
    this.idleTimer = null;
    this.loading = new Map(); // uuid -> entry being loaded
  }

  texture(uuid, { onReady } = {}) {
    let e = this.loading.get(uuid);
    if (!e) {
      e = { id: uuid, state: "loading", pixels: null, width: 0, height: 0, listeners: new Set() };
      this.loading.set(uuid, e);
      this.load(uuid, e);
    }
    if (onReady) e.listeners.add(onReady);
    return e;
  }

  async load(uuid, e) {
    try {
      const caps = this.agent.region?.caps || {};
      const cap = caps.ViewerAsset || caps.GetTexture;
      if (!cap) throw new Error("no texture capability");
      const bytes = await this.agent.caps.fetchAsset(cap, "texture_id", uuid);
      const r = await this.decode(bytes);
      Object.assign(e, { state: "ready", pixels: r.rgba, width: r.width, height: r.height, alpha: r.alpha });
    } catch (err) {
      e.state = "failed";
      console.warn(`[assets] texture ${uuid} failed: ${err.message}`);
    } finally {
      this.loading.delete(uuid);
    }
    for (const fn of e.listeners) {
      try {
        fn(e);
      } catch (x) {
        console.error(x);
      }
    }
    e.listeners.clear();
  }

  decode(bytes) {
    clearTimeout(this.idleTimer);
    if (!this.worker) {
      const w = new Worker(new URL("../render/decoder.worker.js", import.meta.url), { type: "module" });
      w.onmessage = (ev) => {
        const job = this.jobs.get(ev.data.id);
        if (!job) return;
        this.jobs.delete(ev.data.id);
        ev.data.ok ? job.resolve(ev.data.result) : job.reject(new Error(ev.data.error));
        this.idle();
      };
      w.onerror = (ev) => {
        ev.preventDefault?.();
        this.stopWorker(new Error(`decoder worker error: ${ev.message || "failed to load"}`));
      };
      this.worker = w;
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.jobs.set(id, { resolve, reject });
      this.worker.postMessage({ id, kind: "texture", bytes, maxSize: this.maxSize() }, [bytes.buffer]);
    });
  }

  idle() {
    clearTimeout(this.idleTimer);
    if (!this.jobs.size) this.idleTimer = setTimeout(() => this.stopWorker(), IDLE_MS);
  }

  stopWorker(err = new Error("decoder stopped")) {
    clearTimeout(this.idleTimer);
    this.worker?.terminate();
    this.worker = null;
    for (const job of this.jobs.values()) job.reject(err);
    this.jobs.clear();
  }

  dispose() {
    this.stopWorker();
    this.loading.clear();
  }
}
