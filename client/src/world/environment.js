// Environment (Second Life EEP): the sky of a day cycle at a time of day.
//
// "Shared environment" follows the region: the ExtEnvironment capability names
// a day cycle (a settings asset) with a day length and offset, so every viewer
// sees the same time of day. The personal choices (sunrise, midday, sunset,
// midnight) are fixed points in that same day cycle.
import { fromNotation, parseAny } from "../net/llsd.js";

/** Viewers fall back to this day cycle when a region gives them none. */
export const DEFAULT_DAY_CYCLE = "5646d39e-d3d7-6aff-ed71-30fc87d64a91";
const DEFAULT_DAY_LENGTH = 14400; // 4 hours, as in Second Life

/** Personal environments: day fractions (0 midnight, 0.25 sunrise, 0.5 noon, 0.75 sunset). */
export const FIXED_TIMES = { sunrise: 0.25, midday: 0.5, sunset: 0.75, midnight: 0 };
export const ENVIRONMENT_CHOICES = [
  ["shared", "Shared environment"],
  ["sunrise", "Sunrise"],
  ["midday", "Midday"],
  ["sunset", "Sunset"],
  ["midnight", "Midnight"],
];

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const vec = (v, n, d) => Array.from({ length: n }, (_, i) => num(Array.isArray(v) ? v[i] : undefined, d[i]));

/** A settings asset's bytes (LLSD notation, binary or XML) as an object. */
export function parseSettings(bytes) {
  const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
  const t = text.trimStart();
  if (/^<\?\s*llsd\/notation/i.test(t)) return fromNotation(t.slice(t.indexOf("?>") + 2));
  if (t.startsWith("<")) return parseAny(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  if (t.startsWith("{") || t.startsWith("[")) return fromNotation(t);
  return parseAny(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
}

/** The colours and sun of one sky keyframe. Legacy haze values may sit in legacy_haze. */
function skyFrame(f) {
  const h = f.legacy_haze && typeof f.legacy_haze === "object" ? { ...f, ...f.legacy_haze } : f;
  return {
    sunRotation: vec(f.sun_rotation, 4, [0, 0, 0, 1]),
    sunlight: vec(f.sunlight_color, 3, [1, 1, 1]),
    ambient: vec(h.ambient, 3, [0.5, 0.5, 0.5]),
    blueHorizon: vec(h.blue_horizon, 3, [0.5, 0.5, 0.65]),
    blueDensity: vec(h.blue_density, 3, [0.25, 0.45, 0.75]),
  };
}

/**
 * A day cycle (settings object, or the asset's bytes) as its ground-level sky
 * keyframes: { frames: [{ t, sky }] }, sorted by time of day.
 */
export function parseDayCycle(input) {
  const llsd = input && typeof input === "object" && !(input instanceof Uint8Array) ? input : parseSettings(input);
  if (!llsd || llsd.type !== "daycycle") throw new Error("not a day cycle");
  const track = (llsd.tracks || [])[1] || []; // track 0 is water, 1 is the sky at ground level
  const frames = [];
  for (const k of track) {
    const f = llsd.frames?.[k.key_name];
    if (f && f.type === "sky") frames.push({ t: ((num(k.key_keyframe) % 1) + 1) % 1, sky: skyFrame(f) });
  }
  if (!frames.length) throw new Error("day cycle has no sky");
  frames.sort((a, b) => a.t - b.t);
  return { frames };
}

function slerp(a, b, t) {
  let [bx, by, bz, bw] = b;
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  let ka = 1 - t, kb = t;
  if (dot < 0.9995) {
    const th = Math.acos(dot), s = Math.sin(th);
    ka = Math.sin((1 - t) * th) / s;
    kb = Math.sin(t * th) / s;
  }
  const q = [a[0] * ka + bx * kb, a[1] * ka + by * kb, a[2] * ka + bz * kb, a[3] * ka + bw * kb];
  const n = Math.hypot(...q) || 1;
  return q.map((v) => v / n);
}

/** The sun's direction: the quaternion applied to +X (east), Z up. */
export function sunDirection([x, y, z, w]) {
  return [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)];
}

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/** The sky at day fraction t (0..1), blended between the two keyframes around it. */
export function skyAt(day, t) {
  const f = day.frames;
  t = ((t % 1) + 1) % 1;
  let i = f.length - 1;
  for (let k = 0; k < f.length; k++) if (f[k].t <= t) i = k;
  const a = f[i], b = f[(i + 1) % f.length];
  let span = b.t - a.t, into = t - a.t;
  if (span <= 0) span += 1;
  if (into < 0) into += 1;
  const k = f.length === 1 ? 0 : Math.min(1, into / span);
  const rot = slerp(a.sky.sunRotation, b.sky.sunRotation, k);
  return {
    sunDir: sunDirection(rot),
    sunlight: mix(a.sky.sunlight, b.sky.sunlight, k),
    ambient: mix(a.sky.ambient, b.sky.ambient, k),
    blueHorizon: mix(a.sky.blueHorizon, b.sky.blueHorizon, k),
    blueDensity: mix(a.sky.blueDensity, b.sky.blueDensity, k),
  };
}

/** Day fraction now for a shared day cycle. */
export function dayFraction(nowMs, length = DEFAULT_DAY_LENGTH, offset = 0) {
  const len = Math.max(1, length);
  return ((((nowMs / 1000 + offset) % len) + len) % len) / len;
}

/**
 * Keeps the sky in step with the chosen environment.
 *   getEnvironment(caps) -> ExtEnvironment response (or throws)
 *   fetchSettings(caps, assetId) -> the settings asset's bytes
 *   apply(sky) -> draw it
 */
export class EnvironmentController {
  constructor({ getEnvironment, fetchSettings, apply, applySun, log = () => {} }) {
    Object.assign(this, { getEnvironment, fetchSettings, apply, applySun, log });
    this.choice = "shared";
    this.day = null; // parsed day cycle in use
    this.length = DEFAULT_DAY_LENGTH;
    this.offset = 0;
    this.fixedTime = null; // the region holds this day fraction (shared environment only)
    this.cache = new Map(); // asset id -> parsed day cycle
    this.loading = 0; // newest load wins when regions change quickly
  }

  /** True once a day cycle is drawn; until then the simulator's sun is used. */
  get active() {
    return !!this.day;
  }

  setChoice(choice) {
    this.choice = FIXED_TIMES[choice] !== undefined ? choice : "shared";
    this.update();
  }

  /** The region's day cycle: from ExtEnvironment, else the default one. */
  async loadRegion(caps) {
    const token = ++this.loading;
    let assetId = DEFAULT_DAY_CYCLE, length = DEFAULT_DAY_LENGTH, offset = 0, inline = null, fixedTime = null;
    if (caps?.ExtEnvironment) {
      try {
        const env = (await this.getEnvironment(caps))?.environment || {};
        if (env.day_cycle && typeof env.day_cycle === "object") inline = env.day_cycle;
        if (env.day_asset) assetId = String(env.day_asset);
        length = num(env.day_length, length) || length;
        offset = num(env.day_offset, offset);
        // some grids: the region holds one time of day (set by its admins)
        if (env.fixed_time !== undefined && env.fixed_time !== null && Number.isFinite(Number(env.fixed_time))) fixedTime = ((Number(env.fixed_time) % 1) + 1) % 1;
      } catch (e) {
        this.log(`environment: ${e.message}; using the default day cycle`);
      }
    }
    let day = null;
    try {
      day = inline ? parseDayCycle(inline) : await this.dayCycle(caps, assetId);
    } catch (e) {
      this.log(`environment: day cycle ${assetId}: ${e.message}`);
      if (assetId !== DEFAULT_DAY_CYCLE) day = await this.dayCycle(caps, DEFAULT_DAY_CYCLE).catch(() => null);
    }
    if (token !== this.loading) return true; // a newer region took over
    if (day) Object.assign(this, { day, length, offset, fixedTime });
    this.update();
    return !!day;
  }

  async dayCycle(caps, id) {
    if (!this.cache.has(id)) this.cache.set(id, parseDayCycle(await this.fetchSettings(caps, id)));
    return this.cache.get(id);
  }

  /** Day fraction currently shown. */
  time(nowMs = Date.now()) {
    if (this.choice !== "shared") return FIXED_TIMES[this.choice];
    return this.fixedTime ?? dayFraction(nowMs, this.length, this.offset);
  }

  update(nowMs = Date.now()) {
    if (this.day) this.apply(skyAt(this.day, this.time(nowMs)));
    // no day cycle (none could be fetched): a fixed time still places the sun
    else if (this.choice !== "shared") this.applySun?.(fixedSunDirection(this.time(nowMs)));
  }
}

/** Sun direction for a day fraction without a day cycle: rises in the east at 0.25, overhead at 0.5. */
export function fixedSunDirection(t) {
  const a = 2 * Math.PI * (t - 0.25);
  return [Math.cos(a), 0, Math.sin(a)];
}
