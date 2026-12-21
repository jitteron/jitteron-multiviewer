// Texture and mesh fetching/decoding. Downloads go through the relay's
// /api/asset endpoint (disk-cached on the server), decoding happens in a small
// pool of workers so the render loop stays smooth.
import * as THREE from "three/webgpu";
import { parseMeshHeader, LODS } from "../world/mesh.js";

// Texture downloads (see textureBytes): the first request, then up to one of
// these fractions of the file, by the size the texture is drawn at.
const TEXTURE_HEAD_BYTES = 32 * 1024;
const TEXTURE_STEPS = [1 / 16, 1 / 8, 1 / 4, 1 / 2, 1];
const TEXTURE_MAX_BYTES = 256 * 1024; // RGB textures never need more than this
// Textures with alpha go through the pure-JS decoder, which can't read a cut codestream.
const CUT_ALPHA = false;
const TEXTURE_NEAR_M = 20; // textures for things this close decode at full size (maxTextureSize)
const TEXTURE_MID_M = 64; // up to here at half size, beyond at a quarter
const MESH_HEADER_BYTES = 4096;
// Low detail (setDetail({ lowRes: true })): textures only from their first
// TEXTURE_HEAD_BYTES (the same byte range a full load starts with, so the
// cache holds each byte once and a later full load fetches only the rest),
// decoded at most this large; meshes from a low LOD block instead of the high one.
const LOW_TEXTURE_SIZE = 256;
const LOW_LODS = ["low_lod", "lowest_lod", "medium_lod", "high_lod"];
// A download that makes something already drawn sharper (a larger texture, the
// high LOD of a mesh drawn low) counts as this many metres further away, so
// first loads of what isn't drawn at all go ahead of it.
const UPGRADE_M = 64;
// Download order (AssetManager.score): something out of view counts as this
// many metres further away than it is, so it waits behind what is in view
// nearby but still comes before what is far off in view.
const OFFSCREEN_M = 48;
// A download for things all beyond the draw distance (and a margin) scores at
// least this: it waits, not started and not counted as loading, until one of
// them comes in range. The simulator sends objects further out than the draw
// distance (and neighbouring regions'), which aren't drawn.
export const BEYOND = 1e6;
const BEYOND_MARGIN_M = 16;
const MAX_ANCHORS = 6;
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _sphere = new THREE.Sphere();

/** Texture.onUpdate: the image is on the GPU, drop the pixels (keeping the size). */
function dropPixels(tex) {
  const img = tex.image;
  if (img?.data) tex.image = { data: null, width: img.width, height: img.height };
  tex.onUpdate = null;
} // the desktop viewer fetches this much first and expects the header to fit

const NULL = "00000000-0000-0000-0000-000000000000";
// Well-known textures the simulator uses as defaults
export const DEFAULT_TEXTURE = "89556747-24cb-43ed-920b-47caed15465f"; // plywood
export const BLANK_TEXTURE = "5748decc-f629-461c-9a36-a35a221fe21f";
export const TRANSPARENT_TEXTURE = "8dcd4a48-2d37-4909-9f78-f7a9eb4ef903";

const JOB_TIMEOUT_MS = 60_000; // a decode this slow means the worker died (e.g. killed for memory)
const MAX_WORKER_FAILURES = 6; // in a row, without a single decode finishing

/**
 * Decoder workers. A worker that fails to load, throws, or stops answering is
 * replaced and its jobs fail (so textures and meshes count as failed and can
 * be retried) instead of waiting forever; if workers keep failing the pool
 * gives up and every job fails with the reason.
 */
export class WorkerPool {
  constructor(size, makeWorker = () => new Worker(new URL("./decoder.worker.js", import.meta.url), { type: "module" })) {
    this.makeWorker = makeWorker;
    this.workers = [];
    this.queue = [];
    this.jobs = new Map(); // id -> { job, worker, started }
    this.nextId = 1;
    this.failures = 0;
    this.broken = null; // Error once the pool gave up
    for (let i = 0; i < size; i++) this.workers.push(this.spawn());
    this.watchdog = setInterval(() => this.checkStalled(), JOB_TIMEOUT_MS / 4);
    this.watchdog.unref?.();
  }

  spawn() {
    let w;
    try {
      w = this.makeWorker();
    } catch (e) {
      // e.g. module workers unsupported
      const dead = { busy: Infinity, dead: true, postMessage() {}, terminate() {} };
      queueMicrotask(() => this.workerFailed(dead, `cannot start decoder worker: ${e.message}`));
      return dead;
    }
    w.busy = 0;
    w.onmessage = (ev) => {
      const entry = this.jobs.get(ev.data.id);
      if (!entry) return;
      this.jobs.delete(ev.data.id);
      w.busy--;
      this.failures = 0;
      ev.data.ok ? entry.job.resolve(ev.data.result) : entry.job.reject(new Error(ev.data.error));
      this.pump();
    };
    w.onerror = (e) => {
      e.preventDefault?.();
      this.workerFailed(w, `decoder worker error: ${e.message || "failed to load"}`);
    };
    w.onmessageerror = () => this.workerFailed(w, "decoder worker message error");
    return w;
  }

  workerFailed(w, reason) {
    const i = this.workers.indexOf(w);
    if (i < 0) return; // already replaced
    console.error(reason);
    try {
      w.terminate();
    } catch {}
    const err = new Error(reason);
    for (const [id, entry] of this.jobs) {
      if (entry.worker !== w) continue;
      this.jobs.delete(id);
      entry.job.reject(err);
    }
    if (++this.failures >= MAX_WORKER_FAILURES) {
      this.broken = new Error(`decoding is unavailable in this browser (${reason})`);
      console.error(this.broken.message);
      clearInterval(this.watchdog);
      this.workers = [];
      for (const job of this.queue.splice(0)) job.reject(this.broken);
      return;
    }
    this.workers[i] = this.spawn();
    this.pump();
  }

  checkStalled() {
    const now = Date.now();
    for (const entry of this.jobs.values()) {
      if (now - entry.started > JOB_TIMEOUT_MS) this.workerFailed(entry.worker, `decoder worker stopped answering (${entry.job.msg.kind})`);
    }
  }
  /**
   * Queue a decode. Geometry decodes are quick and decide whether anything
   * shows at all, so they go ahead of textures; within each, lower priority
   * (nearer) first, and in order of arrival for equal priority.
   */
  run(msg, transfer, priority = 100) {
    return new Promise((resolve, reject) => {
      if (this.broken) return reject(this.broken);
      const job = { msg, transfer, resolve, reject, rank: [msg.kind === "texture" ? 1 : 0, priority] };
      const before = (a, b) => a.rank[0] < b.rank[0] || (a.rank[0] === b.rank[0] && a.rank[1] < b.rank[1]);
      let i = this.queue.length;
      while (i > 0 && before(job, this.queue[i - 1])) i--;
      this.queue.splice(i, 0, job);
      this.pump();
    });
  }
  pump() {
    while (this.queue.length && this.workers.length) {
      const w = this.workers.reduce((a, b) => (a.busy <= b.busy ? a : b));
      if (w.busy >= 2) return;
      const job = this.queue.shift();
      const id = this.nextId++;
      this.jobs.set(id, { job, worker: w, started: Date.now() });
      w.busy++;
      try {
        w.postMessage({ ...job.msg, id }, job.transfer || []);
      } catch (e) {
        this.jobs.delete(id);
        w.busy--;
        job.reject(e);
      }
    }
  }
}

/** Download queue with priorities (lower = sooner) and limited concurrency. */
/**
 * Downloads waiting for a slot, lowest score first. A score is a number or a
 * function (see AssetManager.score: distance from the camera, things out of
 * view later). Functions are evaluated again whenever the camera has moved
 * (`view.gen` changed), so turning around reorders what is still waiting.
 */
class FetchQueue {
  constructor(concurrency, view = { gen: 0 }) {
    this.concurrency = concurrency;
    this.view = view;
    this.active = 0;
    this.items = [];
    this.started = new Set(); // performance.now() of each download under way, as { at }
  }
  add(prio, fn) {
    return new Promise((resolve, reject) => {
      this.items.push({ prio, fn, resolve, reject, score: 0, gen: -1 });
      this.pump();
    });
  }
  scoreOf(it) {
    if (typeof it.prio !== "function") return it.prio;
    if (it.gen !== this.view.gen) {
      it.score = it.prio();
      it.gen = this.view.gen;
    }
    return it.score;
  }
  /** Waiting downloads for what is within draw distance (the rest is parked: see BEYOND). */
  waiting() {
    let n = 0;
    for (const it of this.items) if (this.scoreOf(it) < BEYOND) n++;
    return n;
  }
  /** Seconds the oldest download under way has taken (0 when none). */
  oldestActive() {
    let first = Infinity;
    for (const s of this.started) first = Math.min(first, s.at);
    return first === Infinity ? 0 : (performance.now() - first) / 1000;
  }
  pump() {
    while (this.active < this.concurrency && this.items.length) {
      let best = 0;
      let bestScore = this.scoreOf(this.items[0]);
      for (let i = 1; i < this.items.length; i++) {
        const s = this.scoreOf(this.items[i]);
        if (s < bestScore) {
          best = i;
          bestScore = s;
        }
      }
      // all that waits is for things beyond the draw distance: it starts when they come in range
      if (bestScore >= BEYOND) return;
      const it = this.items.splice(best, 1)[0];
      this.active++;
      const s = { at: performance.now() };
      this.started.add(s);
      it.fn().then(it.resolve, it.reject).finally(() => {
        this.active--;
        this.started.delete(s);
        this.pump();
      });
    }
  }
}

export class AssetManager {
  constructor() {
    this.textures = new Map(); // uuid -> entry
    this.meshes = new Map();
    this.anims = new Map();
    this.pool = new WorkerPool(Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)));
    // What the camera sees (setView), for the order of downloads (score).
    this.view = { gen: 0, valid: false, pos: new THREE.Vector3(), frustum: new THREE.Frustum(), at: 0 };
    // Separate queues: large texture downloads must not hold up the geometry
    // (meshes, material assets, animations) that decides what is drawn at all.
    this.fetches = new FetchQueue(16, this.view); // textures and bakes
    this.geometryFetches = new FetchQueue(16, this.view); // meshes, glTF materials, animations
    this.caps = null;
    this.textureCap = null;
    this.meshCap = null;
    this.maxTextureSize = 1024;
    this.lowRes = false; // see setDetail
    this.loadTextures = true;
    this.onMeshUpgrade = null; // (uuid) => void: a mesh drawn at a low LOD now has a better one
    this.stats = { texturesLoaded: 0, texturesFailed: 0, meshesLoaded: 0, meshesFailed: 0, animsFailed: 0, bytes: 0 };
    this.failures = []; // recent { kind, id, error } for the diagnostics panel
    this.placeholder = makeSolid(200, 200, 200, 255);
    this.placeholder.name = "placeholder";
    this.transparent = makeSolid(255, 255, 255, 0);
  }

  /**
   * Downloads and decodes waiting or under way (an MCP picture says when it
   * was taken too early; the 3D view's Rendered mark). Textures and meshes
   * asked for before the region gave its asset capability count too: they
   * wait for it, not in a queue.
   */
  pendingCount() {
    const d = this.loadingDetail();
    return d.textures.waiting + d.textures.active + d.geometry.waiting + d.geometry.active + d.decoding + d.waitingForCaps;
  }

  /**
   * What pendingCount is made of, for diagnosis (MCP viewer_info): per
   * download queue those waiting, under way, parked (beyond the draw
   * distance) and how long the oldest under way has taken; decodes; and what
   * waits for the region's asset capability.
   */
  loadingDetail() {
    const q = (f) => ({ waiting: f.waiting(), active: f.active, parked: f.items.length - f.waiting(), oldestActiveSec: Math.round(f.oldestActive()) });
    let waitingForCaps = 0;
    if (!this.textureCap) for (const e of this.textures.values()) if (e.state === "nocap") waitingForCaps++;
    if (!this.meshCap) for (const e of this.meshes.values()) if (e.state === "nocap") waitingForCaps++;
    return { textures: q(this.fetches), geometry: q(this.geometryFetches), decoding: this.pool.queue.length + this.pool.jobs.size, waitingForCaps };
  }

  setCaps(caps, capMap) {
    this.caps = caps;
    if (capMap.ViewerAsset) {
      this.animCap = capMap.ViewerAsset;
      this.textureCap = capMap.ViewerAsset;
      this.meshCap = capMap.ViewerAsset;
      this.meshParam = "mesh_id";
      this.materialCap = capMap.ViewerAsset; // glTF material assets (material_id)
    }
    if (!this.textureCap && capMap.GetTexture) this.textureCap = capMap.GetTexture;
    if (!this.meshCap && (capMap.GetMesh2 || capMap.GetMesh)) this.meshCap = capMap.GetMesh2 || capMap.GetMesh;
    // retry anything that failed for lack of caps
    for (const e of this.textures.values()) if (e.state === "nocap") this.loadTexture(e.id, e);
    for (const [id, e] of this.meshes) if (e.state === "nocap") this.loadMesh(id, e);
    for (const [id, e] of this.anims) if (e.state === "nocap") this.loadAnimation(id, e);
  }

  /**
   * How much to download. `lowRes`: only the low-resolution part of textures
   * (their first byte range) and a low LOD of meshes. `textures: false`: no
   * textures at all (bakes included), only geometry: meshes, prims and the
   * sculpt maps that shape sculpted prims; faces stay plain grey.
   * Turning either back off loads what was left out: skipped textures, then
   * the rest of each low-resolution texture and the high LOD of each mesh,
   * behind first loads of anything new (UPGRADE_M).
   */
  setDetail({ lowRes = this.lowRes, textures = this.loadTextures } = {}) {
    const sharper = this.lowRes && !lowRes;
    const texturesOn = !this.loadTextures && textures;
    this.lowRes = !!lowRes;
    this.loadTextures = !!textures;
    if (texturesOn) for (const e of this.textures.values()) if (e.state === "skipped") this.loadTexture(e.id, e);
    if (sharper) {
      for (const e of this.textures.values()) {
        if (e.state === "ready" && !e.upgrading && e.decodedSize && this.sizeFor(e) > e.decodedSize && Math.max(e.fullWidth || 0, e.fullHeight || 0) > Math.max(e.width, e.height)) this.loadTexture(e.id, e);
      }
      for (const [id, e] of this.meshes) if (e.state === "ready" && e.lowOnly) this.upgradeMesh(id, e);
    }
  }

  /**
   * The camera moved: downloads still waiting are ordered again by what is now
   * near and in view, and textures that came closer are fetched in more
   * detail. Called by the world a few times a second.
   */
  setView(camera) {
    const v = this.view;
    camera.updateMatrixWorld();
    _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    v.frustum.setFromProjectionMatrix(_m);
    v.pos.setFromMatrixPosition(camera.matrixWorld);
    v.valid = true;
    v.gen++;
    this.fetches.pump();
    this.geometryFetches.pump();
    if (performance.now() - v.at > 1000) {
      v.at = performance.now();
      this.refreshSizes();
    }
  }

  /**
   * Download order for an asset used by `anchors` (see anchorOf in the world):
   * the distance in metres from the camera to the nearest of them, and
   * OFFSCREEN_M more for one outside the view, so what is close and in front
   * comes first. `fallback` (the old fixed priority) when nothing is known.
   */
  score(anchors, fallback) {
    const v = this.view;
    if (!v.valid || !anchors?.length) return fallback;
    let best = Infinity;
    let nearest = Infinity; // metres, in view or not
    for (const a of anchors) {
      if (a.fixed != null) {
        best = Math.min(best, a.fixed);
        nearest = 0;
        continue;
      }
      const d = this.anchorDistance(a);
      if (d == null) continue;
      nearest = Math.min(nearest, d);
      _sphere.center.copy(_v);
      _sphere.radius = a.radius;
      best = Math.min(best, v.frustum.intersectsSphere(_sphere) ? d : d + OFFSCREEN_M);
    }
    if (best === Infinity) return fallback;
    return nearest > (v.far ?? Infinity) + BEYOND_MARGIN_M ? BEYOND + best : best;
  }

  /** Objects further than `d` metres from the camera aren't drawn: their downloads wait (see BEYOND). */
  setFar(d) {
    this.view.far = d;
    this.view.gen++;
    this.fetches.pump();
    this.geometryFetches.pump();
  }

  /** Metres from the camera to an anchor's surface (leaves its centre in _v), or null if it isn't placed. */
  anchorDistance(a) {
    const n = a.node;
    if (!n?.parent) return null; // not in the scene (yet)
    _v.setFromMatrixPosition(n.matrixWorld);
    return Math.max(0, _v.distanceTo(this.view.pos) - a.radius);
  }

  /** The nearest an asset's users are to the camera, in metres (or `fallback`). */
  cameraDistance(anchors, fallback) {
    if (!this.view.valid || !anchors?.length) return fallback;
    let best = Infinity;
    for (const a of anchors) {
      const d = a.fixed != null ? a.fixed : this.anchorDistance(a);
      if (d != null) best = Math.min(best, d);
    }
    return best === Infinity ? fallback : best;
  }

  /** Remember who uses an asset (up to MAX_ANCHORS), for score(). */
  addAnchor(e, anchor) {
    if (!anchor) return;
    e.anchors ??= [];
    if (e.anchors.some((a) => a === anchor || (a.node && a.node === anchor.node))) return;
    if (e.anchors.length >= MAX_ANCHORS) e.anchors.shift();
    e.anchors.push(anchor);
  }

  /** Textures decoded small for something far away, now close to the camera: fetch and decode them larger. */
  refreshSizes() {
    for (const e of this.textures.values()) {
      if (e.state !== "ready" || e.upgrading || !e.anchors || !e.decodedSize) continue;
      if (Math.max(e.fullWidth || 0, e.fullHeight || 0) <= Math.max(e.width, e.height)) continue;
      const d = this.cameraDistance(e.anchors, e.priority);
      if (d < e.priority) e.priority = d;
      if (this.sizeFor(e) > e.decodedSize) this.loadTexture(e.id, e);
    }
  }

  /** Download (relay or native, see caps.fetchAsset); transient failures (network, 5xx, 429) are retried twice. */
  async download(cap, param, id, prio, range) {
    for (let attempt = 0; ; attempt++) {
      try {
        const queue = param === "texture_id" || param === "bake" ? this.fetches : this.geometryFetches;
        return await queue.add(prio, async () => {
          const buf = await this.caps.fetchAsset(cap, param, id, range);
          this.stats.bytes += buf.length;
          return buf;
        });
      } catch (e) {
        const transient = !e.status || e.status >= 500 || e.status === 429;
        if (!transient || attempt >= 2) throw e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }

  fail(kind, id, err) {
    const error = err?.message || String(err);
    this.failures.push({ kind, id, error, at: Date.now() });
    if (this.failures.length > 30) this.failures.shift();
    console.warn(`[assets] ${kind} ${id} failed: ${error}`);
  }

  /**
   * Returns an entry { texture, alpha, listeners } whose `texture` is swapped
   * in place once decoded. `onReady(entry)` fires when the real texture lands.
   * `linear`: the picture is data, not colour (a PBR normal or
   * metallic-roughness map): it is kept as its own entry, read without the
   * sRGB curve.
   */
  texture(uuid, { onReady, priority = 100, keepPixels = false, url = null, anchor = null, linear = false } = {}) {
    if (!uuid || uuid === NULL) uuid = BLANK_TEXTURE;
    if (uuid === BLANK_TEXTURE || uuid === TRANSPARENT_TEXTURE) linear = false;
    const key = linear ? `${uuid}|linear` : uuid;
    let e = this.textures.get(key);
    if (!e) {
      e = { id: uuid, texture: this.placeholder, alpha: "none", state: "new", listeners: new Set(), priority, keepPixels, pixels: null, url, linear };
      this.textures.set(key, e);
      if (uuid === BLANK_TEXTURE) {
        e.texture = makeSolid(255, 255, 255, 255);
        e.state = "ready";
      } else if (uuid === TRANSPARENT_TEXTURE) {
        e.texture = this.transparent;
        e.alpha = "blend";
        e.state = "ready";
      }
    }
    e.priority = Math.min(e.priority, priority);
    this.addAnchor(e, anchor);
    // decoded smaller for something far away and now wanted closer up: decode it again larger
    if (e.state === "ready" && !e.upgrading && e.decodedSize && this.sizeFor(e) > e.decodedSize && Math.max(e.fullWidth || 0, e.fullHeight || 0) > Math.max(e.width, e.height)) {
      this.loadTexture(uuid, e);
    }
    if (keepPixels && !e.keepPixels) {
      e.keepPixels = true;
      // sculpt maps and previews load even without textures (see setDetail)
      if (e.state === "skipped") e.state = "new";
      // decoded earlier for display only: decode again to keep the pixels (sculpt maps)
      if (e.state === "ready" && !e.pixels && e.id !== BLANK_TEXTURE) e.state = "new";
    }
    if (onReady) {
      if (e.state === "ready" && (!e.keepPixels || e.pixels)) onReady(e);
      else e.listeners.add(onReady);
    }
    if (e.state === "new") this.loadTexture(uuid, e);
    return e;
  }

  /**
   * The size a texture is decoded at. Like the desktop viewer's discard
   * levels, distant objects get smaller textures: decoding everything at
   * full size takes gigabytes, more than phones (and many laptops) have.
   * Priority is the distance in metres; bakes and sculpt maps are always full size.
   */
  sizeFor(e) {
    const max = this.maxTextureSize;
    if (e.url || e.keepPixels) return max;
    if (this.lowRes) return Math.min(max, LOW_TEXTURE_SIZE);
    if (e.priority <= TEXTURE_NEAR_M) return max;
    if (e.priority <= TEXTURE_MID_M) return Math.max(128, max >> 1);
    return Math.max(128, max >> 2);
  }

  /**
   * Put a texture on the GPU now rather than when it is first drawn, so its
   * pixels can be dropped from memory (textures of objects out of view would
   * otherwise hold theirs indefinitely).
   */
  upload(tex) {
    if (!this.renderer) return;
    try {
      this.renderer.initTexture(tex);
    } catch (err) {
      console.debug("[assets] texture upload deferred:", err.message);
    }
  }

  /**
   * The bytes of a texture needed to decode it at `size` (longest side), like
   * the desktop viewer's discard levels: Second Life textures are JPEG 2000
   * with quality layers, and the start of the codestream decodes at reduced
   * resolution almost as well as the whole. The first TEXTURE_HEAD_BYTES tell
   * the dimensions and (X-Asset-Size) the file size, and are enough for most
   * distant textures; one more request goes up to a fixed fraction of the file
   * (TEXTURE_STEPS), the same for every viewer so the byte ranges cache well.
   * A texture decoded again larger re-reads its earlier parts, which come from
   * the browser's cache, and fetches only the rest. Returns { bytes, cut }.
   */
  async textureBytes(uuid, e, size, prio, whole = false) {
    const parts = [];
    let have = 0;
    const ranges = [];
    for (const [a, b] of e.ranges || [[0, TEXTURE_HEAD_BYTES]]) {
      const buf = await this.download(this.textureCap, "texture_id", uuid, prio, `${a}-${b - 1}`);
      parts.push(buf);
      ranges.push([a, a + buf.length]);
      have += buf.length;
      if (buf.total) e.total = buf.total;
      if (buf.length < b - a) {
        e.total = have; // shorter than asked: that's all of it
        break;
      }
    }
    if (!e.total) {
      // no size from the server: as before, the whole texture
      const whole = await this.download(this.textureCap, "texture_id", uuid, prio);
      e.ranges = null;
      e.total = whole.length;
      return { bytes: whole, cut: false };
    }
    const info = j2cInfo(parts[0]);
    let need = whole ? e.total : Math.min(e.total, info ? textureBytesFor(e.total, info, size) : e.total);
    // low detail: no more than the first part, unless it can't be decoded cut (alpha)
    const alpha = info && !CUT_ALPHA && (info.comps >= 4 || info.comps === 2);
    if (this.lowRes && !whole && !alpha && !e.url && !e.keepPixels) need = Math.min(need, Math.max(have, TEXTURE_HEAD_BYTES));
    if (need > have) {
      const buf = await this.download(this.textureCap, "texture_id", uuid, prio, `${have}-${need - 1}`);
      parts.push(buf);
      ranges.push([have, have + buf.length]);
      have += buf.length;
    }
    e.ranges = ranges;
    return { bytes: parts.length === 1 ? parts[0] : concat(parts, have), cut: have < e.total };
  }

  async loadTexture(uuid, e) {
    if (!this.loadTextures && !e.keepPixels && e.state !== "ready") {
      e.state = "skipped"; // listeners wait until textures are turned on again
      return;
    }
    if (!this.textureCap && !e.url) {
      e.state = "nocap";
      return;
    }
    // an upgrade keeps drawing the smaller texture until the larger one is ready
    const upgrade = e.state === "ready" && e.texture !== this.placeholder;
    if (upgrade) e.upgrading = true;
    else e.state = "loading";
    const maxSize = this.sizeFor(e);
    // nearest to the camera and in view first, re-evaluated as the camera moves
    // (a larger copy of a texture already drawn waits behind first loads)
    const prio = upgrade ? () => this.score(e.anchors, e.priority) + UPGRADE_M : () => this.score(e.anchors, e.priority);
    try {
      // Baked avatar textures come from the appearance service URL as-is, whole
      const { bytes, cut } = e.url ? { bytes: await this.download(e.url, "bake", uuid, prio), cut: false } : await this.textureBytes(uuid, e, maxSize, prio);
      let r;
      // keep a cut codestream: if it doesn't decode, only the rest is fetched
      const kept = cut ? bytes.slice() : null;
      try {
        r = await this.pool.run({ kind: "texture", bytes, maxSize }, [bytes.buffer], prio());
      } catch (err) {
        // a cut codestream that doesn't decode: fetch the rest of it (by byte
        // range after the parts already fetched, so the cache holds no second copy)
        if (!cut) throw err;
        const rest = await this.download(this.textureCap, "texture_id", uuid, prio, `${kept.length}-${e.total - 1}`);
        const whole = concat([kept, rest], kept.length + rest.length);
        e.ranges = [...(e.ranges || []), [kept.length, whole.length]];
        r = await this.pool.run({ kind: "texture", bytes: whole, maxSize }, [whole.buffer], prio());
      }
      e.decodedSize = maxSize;
      e.fullWidth = r.fullWidth;
      e.fullHeight = r.fullHeight;
      if (upgrade) {
        // same texture object, so every material using it picks up the larger image
        e.upgrading = false;
        const tex = e.texture;
        tex.dispose(); // free the GPU copy: the size changes
        tex.image = { data: r.rgba, width: r.width, height: r.height };
        tex.onUpdate = e.keepPixels ? null : dropPixels;
        tex.needsUpdate = true;
        this.upload(tex);
        e.width = r.width;
        e.height = r.height;
        if (e.keepPixels) e.pixels = r.rgba;
        return;
      }
      const tex = new THREE.DataTexture(r.rgba, r.width, r.height, THREE.RGBAFormat, THREE.UnsignedByteType);
      tex.colorSpace = e.linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = 4;
      tex.needsUpdate = true;
      tex.name = uuid;
      // once on the GPU the pixels are not needed in memory any more
      if (!e.keepPixels) tex.onUpdate = dropPixels;
      this.upload(tex);
      e.texture = tex;
      e.alpha = r.alpha;
      e.width = r.width;
      e.height = r.height;
      if (e.keepPixels) e.pixels = r.rgba;
      e.state = "ready";
      this.stats.texturesLoaded++;
    } catch (err) {
      if (upgrade) {
        // keep the smaller texture
        e.upgrading = false;
        console.debug(`[assets] texture ${uuid}: upgrade failed: ${err.message}`);
        return;
      }
      e.state = "failed";
      e.texture = this.placeholder;
      this.stats.texturesFailed++;
      this.fail(e.url ? "bake" : "texture", uuid, err);
    }
    const ls = [...e.listeners];
    e.listeners.clear();
    for (const fn of ls) {
      try {
        fn(e);
      } catch (x) {
        console.error(x);
      }
    }
  }

  /** Keyframe animations: resolves to a parsed .anim or null. */
  animation(uuid) {
    let e = this.anims.get(uuid);
    if (!e) {
      e = { state: "new", promise: null, resolve: null };
      e.promise = new Promise((res) => (e.resolve = res));
      this.anims.set(uuid, e);
      this.loadAnimation(uuid, e);
    }
    return e.promise;
  }

  async loadAnimation(uuid, e) {
    if (!this.meshCap && !this.textureCap) {
      e.state = "nocap";
      return;
    }
    e.state = "loading";
    try {
      const bytes = await this.download(this.animCap || this.meshCap || this.textureCap, "animatn_id", uuid, 1);
      const r = await this.pool.run({ kind: "anim", bytes }, [bytes.buffer]);
      e.state = "ready";
      e.resolve(r);
    } catch (err) {
      e.state = "failed";
      this.stats.animsFailed++;
      this.fail("animation", uuid, err);
      e.resolve(null);
    }
  }

  /** A glTF material asset's bytes (binary LLSD); rejects without a ViewerAsset capability. */
  async materialAsset(uuid, priority = 30) {
    if (!this.materialCap) throw Object.assign(new Error("no ViewerAsset capability yet"), { nocap: true });
    return this.download(this.materialCap, "material_id", uuid, priority);
  }

  /** A sound asset's bytes (Ogg Vorbis); rejects without a ViewerAsset capability. */
  async soundAsset(uuid, priority = 20) {
    if (!this.materialCap) throw Object.assign(new Error("no ViewerAsset capability yet"), { nocap: true });
    return this.download(this.materialCap, "sound_id", uuid, priority);
  }

  /** Mesh assets: resolves to { faces, skin } */
  mesh(uuid, priority = 100, anchor = null) {
    let e = this.meshes.get(uuid);
    if (!e) {
      e = { id: uuid, state: "new", priority, promise: null, resolve: null };
      e.promise = new Promise((res) => (e.resolve = res));
      this.meshes.set(uuid, e);
      this.addAnchor(e, anchor);
      this.loadMesh(uuid, e);
    } else this.addAnchor(e, anchor);
    return e.promise;
  }

  async loadMesh(uuid, e) {
    if (!this.meshCap) {
      e.state = "nocap";
      return;
    }
    e.state = "loading";
    try {
      // nearest to the camera and in view first, re-evaluated as the camera moves
      const lowRes = this.lowRes;
      const r = await this.fetchMeshByRanges(uuid, () => this.score(e.anchors, e.priority), lowRes ? LOW_LODS : LODS);
      e.state = "ready";
      this.stats.meshesLoaded++;
      e.lod = r.lod;
      e.lowOnly = lowRes && r.lod !== "high_lod";
      e.resolve(r);
      // low detail was turned off while this loaded
      if (e.lowOnly && !this.lowRes) this.upgradeMesh(uuid, e);
    } catch (err) {
      e.state = "failed";
      this.stats.meshesFailed++;
      this.fail("mesh", uuid, err);
      e.resolve(null);
    }
  }

  /**
   * A mesh loaded at a low LOD (low detail): fetch its high LOD block (the
   * header comes from the cache) and tell the world (onMeshUpgrade) to rebuild
   * what uses it. Until then the low LOD stays drawn; `mesh()` resolves to the
   * better one from then on.
   */
  async upgradeMesh(uuid, e) {
    if (e.upgrading || !this.meshCap) return;
    e.upgrading = true;
    try {
      const r = await this.fetchMeshByRanges(uuid, () => this.score(e.anchors, e.priority) + UPGRADE_M, LODS);
      e.lowOnly = false;
      if (r.lod === e.lod) return;
      e.lod = r.lod;
      e.promise = Promise.resolve(r);
      this.onMeshUpgrade?.(uuid);
    } catch (err) {
      console.debug(`[assets] mesh ${uuid}: upgrade failed: ${err.message}`);
    } finally {
      e.upgrading = false;
    }
  }

  /**
   * Fetch a mesh like the desktop viewer: the header first (a 4 KB range),
   * then only the LOD block that will be drawn (highest available) and the
   * skin block, each by byte range. A LOD that fails to decode falls back to
   * the next one in `order` (highest first, or LOW_LODS for low detail).
   */
  async fetchMeshByRanges(uuid, prio, order = LODS) {
    const head = await this.download(this.meshCap, "mesh_id", uuid, prio, `0-${MESH_HEADER_BYTES - 1}`);
    let header, headerSize;
    try {
      ({ header, headerSize } = parseMeshHeader(head));
    } catch (err) {
      throw new Error(`mesh header unreadable (${head.length} bytes): ${err.message}`);
    }
    const blockRange = (info) => {
      const a = headerSize + info.offset;
      return `${a}-${a + info.size - 1}`;
    };
    // Finish meshes that have started before starting new ones: the blocks
    // after the header jump ahead of other meshes' headers (lower = sooner).
    // Otherwise hundreds of headers download first and no mesh completes.
    const score = prio;
    prio = typeof score === "function" ? () => score() - 100000 : score - 100000;
    // the skin block and the first LOD are fetched in parallel
    const lods = order.filter((n) => header[n]?.size);
    const skinP = header.skin?.size ? this.download(this.meshCap, "mesh_id", uuid, prio, blockRange(header.skin)) : Promise.resolve(null);
    const firstP = lods.length ? this.download(this.meshCap, "mesh_id", uuid, prio, blockRange(header[lods[0]])).catch((err) => err) : null;
    const skinBytes = await skinP;
    let lastErr = null;
    for (const lodName of lods) {
      const info = header[lodName];
      try {
        let lodBytes = lodName === lods[0] ? await firstP : await this.download(this.meshCap, "mesh_id", uuid, prio, blockRange(info));
        if (lodBytes instanceof Error) throw lodBytes;
        if (lodBytes.length < info.size) throw new Error(`${lodName} block truncated (${lodBytes.length}/${info.size})`);
        const skin = skinBytes ? skinBytes.slice() : null;
        const transfer = [lodBytes.buffer, ...(skin ? [skin.buffer] : [])];
        const r = await this.pool.run({ kind: "mesh-parts", lodBytes, skinBytes: skin, lodName }, transfer, typeof score === "function" ? score() : score);
        if (lodName !== "high_lod" && order === LODS) console.info(`[assets] mesh ${uuid}: using ${lodName}`);
        return r;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("mesh has no geometry");
  }

  clear() {
    for (const e of this.textures.values()) if (e.texture !== this.placeholder && e.texture !== this.transparent) e.texture.dispose?.();
    this.textures.clear();
    this.meshes.clear();
  }
}

/** Width, height and component count from a JPEG 2000 codestream's SIZ marker, or null. */
export function j2cInfo(bytes) {
  for (let i = 0; i < Math.min(bytes.length - 42, 2048); i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0x4f && bytes[i + 2] === 0xff && bytes[i + 3] === 0x51) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + i, 42);
      return { w: dv.getUint32(8) - dv.getUint32(16), h: dv.getUint32(12) - dv.getUint32(20), comps: dv.getUint16(40) };
    }
  }
  return null;
}

/**
 * How many bytes of a `total`-byte texture to fetch to decode it at `size`
 * (longest side): about twice the share of the pixels drawn, rounded up to a
 * TEXTURE_STEPS fraction. Measured on Second Life textures, that decodes within
 * ~40-55 dB PSNR of the whole file at the drawn size. Textures with alpha are
 * fetched whole unless CUT_ALPHA.
 */
export function textureBytesFor(total, { w, h, comps }, size) {
  if (!CUT_ALPHA && (comps >= 4 || comps === 2)) return total;
  const ratio = Math.min(1, size / Math.max(w, h, 1));
  const want = Math.min(1, 2 * ratio * ratio);
  const step = TEXTURE_STEPS.find((s) => s >= want) ?? 1;
  const bytes = step >= 1 ? total : Math.max(TEXTURE_HEAD_BYTES, Math.ceil(total * step));
  // even close up, the first TEXTURE_MAX_BYTES of a big texture decode with little visible loss
  return Math.min(bytes, Math.max(TEXTURE_MAX_BYTES, TEXTURE_HEAD_BYTES));
}

function concat(parts, length) {
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function makeSolid(r, g, b, a) {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}
