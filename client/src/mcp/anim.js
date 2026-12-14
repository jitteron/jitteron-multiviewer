// Animation uploads through the MCP interface: a BVH motion file made into a
// Second Life animation (the .anim format, LLKeyframeMotion), or an .anim file
// checked and sent as it is (its settings may be changed on the way).
//
// BVH is read as the desktop viewer's importer reads it (LLBVHLoader):
// - The root joint is the hip: mPelvis, or an alias of it ("hip").
// - Joints are the avatar skeleton's bones (mPelvis, mChest, … and the Bento
//   bones) or their aliases: the Poser names hip, abdomen, chest, neck, head,
//   figureHair, l/rCollar, l/rShldr, l/rForeArm, l/rHand, l/rThigh, l/rShin,
//   l/rFoot. Other joints are left out (their children still count).
// - BVH is Y up and faces +Z; Second Life is Z up and faces +X:
//   (x, y, z) becomes (z, x, y).
// - The first frame is the reference pose: it is not played, and a joint that
//   never moves away from it is left out of the animation. The hip's rotation
//   and position are taken relative to it.
// - Positions are in inches (options.scale: metres per BVH unit). Only the
//   hip's are used: Second Life keeps it within 5 m of where it starts.
//
// The .anim layout (little-endian): U16 version 1, U16 sub-version 0, S32
// priority, F32 duration, emote name (C string), F32 loop in, F32 loop out, S32
// loop, F32 ease in, F32 ease out, U32 hand pose, U32 joints; per joint its name,
// S32 priority, S32 rotation keys of U16 time, x, y, z (the quaternion's vector
// part, w ≥ 0, over -1..1), S32 position keys of U16 time, x, y, z (-5..5 m);
// then S32 constraints of 86 bytes each. Times are quantized over the duration.

export const MAX_DURATION = 60; // seconds, as Second Life allows
export const MAX_PRIORITY = 6;
export const DEFAULT_PRIORITY = 3;
export const DEFAULT_EASE = 0.3; // seconds, the viewer importer's default
export const INCH = 0.0254;
const MAX_OFFSET = 5; // metres: the hip's position keys are quantized over -5..5
const CONSTRAINT_SIZE = 86;
const MAX_KEYS = 65535;

/** Second Life's hand poses, by their number in the .anim header. */
export const HAND_POSES = ["spread", "relaxed", "point", "fist", "relaxed left", "point left", "fist left", "relaxed right", "point right", "fist right", "salute right", "typing", "peace right", "palm right"];
const DEFAULT_HAND_POSE = 1; // relaxed

/** The Poser joint names the viewer takes for the classic skeleton (avatar_skeleton.xml aliases). */
export const POSER_NAMES = {
  hip: "mPelvis", abdomen: "mTorso", chest: "mChest", neck: "mNeck", head: "mHead", figureHair: "mSkull",
  lCollar: "mCollarLeft", lShldr: "mShoulderLeft", lForeArm: "mElbowLeft", lHand: "mWristLeft",
  rCollar: "mCollarRight", rShldr: "mShoulderRight", rForeArm: "mElbowRight", rHand: "mWristRight",
  lThigh: "mHipLeft", lShin: "mKneeLeft", lFoot: "mAnkleLeft",
  rThigh: "mHipRight", rShin: "mKneeRight", rFoot: "mAnkleRight",
};

export class AnimError extends Error {}
const fail = (m) => {
  throw new AnimError(m);
};

// ---- joint names ---------------------------------------------------------------------

/**
 * name -> the skeleton bone it animates, or null. With the avatar skeleton
 * ({ bones, aliases } from avatar/formats.js parseSkeleton) only its bones and
 * aliases count; without it, the Poser names and any mName.
 */
export function jointNames(skeleton = null) {
  const exact = new Map();
  if (skeleton?.bones) {
    for (const [name, b] of skeleton.bones) if (name !== "mRoot" && !b.volume) exact.set(name, name);
    for (const [alias, name] of skeleton.aliases || []) if (exact.has(name)) exact.set(alias, name);
  } else {
    for (const [alias, name] of Object.entries(POSER_NAMES)) exact.set(alias, name);
  }
  for (const [alias, name] of Object.entries(POSER_NAMES)) if (!exact.has(alias) && (!skeleton?.bones || exact.has(name))) exact.set(alias, name);
  const lower = new Map([...exact].map(([k, v]) => [k.toLowerCase(), v]));
  return (raw) => {
    const n = String(raw).replace(/^avatar_/, "");
    if (exact.has(n)) return exact.get(n);
    if (lower.has(n.toLowerCase())) return lower.get(n.toLowerCase());
    if (!skeleton?.bones && /^m[A-Z][A-Za-z0-9]*$/.test(n) && n !== "mRoot") return n;
    return null;
  };
}

// ---- quaternions [x, y, z, w] ------------------------------------------------------------

const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qinv = (q) => [-q[0], -q[1], -q[2], q[3]];
const qdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
function qnorm(q) {
  const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return q.map((v) => v / n);
}
function qaxis(axis, deg) {
  const h = (deg * Math.PI) / 360;
  const q = [0, 0, 0, Math.cos(h)];
  q[axis] = Math.sin(h);
  return q;
}
function qrot(q, v) {
  const p = qmul(qmul(q, [v[0], v[1], v[2], 0]), qinv(q));
  return [p[0], p[1], p[2]];
}
/** The angle in radians between two rotations. */
const qangle = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(qdot(a, b))));
function qslerp(a, b, t) {
  let d = qdot(a, b);
  const bb = d < 0 ? b.map((v) => -v) : b;
  d = Math.abs(d);
  if (d > 0.9995) return qnorm(a.map((v, i) => v + (bb[i] - v) * t));
  const th = Math.acos(d), s = Math.sin(th);
  const wa = Math.sin((1 - t) * th) / s, wb = Math.sin(t * th) / s;
  return a.map((v, i) => wa * v + wb * bb[i]);
}

// BVH axes to Second Life's: (x, y, z) -> (z, x, y), a rotation, so a
// quaternion's vector part moves the same way.
const vecToSL = (v) => [v[2], v[0], v[1]];
const rotToSL = (q) => [q[2], q[0], q[1], q[3]];

// ---- reading BVH ---------------------------------------------------------------------------

/** A BVH file's joints and frames: { joints: [{ name, parent, channels: [{ pos, axis }] }], frames: [[…]], frameTime }. */
export function parseBvh(bytes) {
  const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
  const tokens = [];
  const lines = text.split(/\r?\n|\r/);
  lines.forEach((line, i) => {
    for (const t of line.trim().split(/\s+/)) if (t) tokens.push({ t, line: i + 1 });
  });
  let p = 0;
  const peek = () => tokens[p]?.t;
  const at = () => (tokens[p] ? ` (line ${tokens[p].line})` : " (at the end of the file)");
  const next = (what) => {
    if (p >= tokens.length) fail(`The BVH file ends early: ${what} expected.`);
    return tokens[p++].t;
  };
  const expect = (word) => {
    const w = peek();
    if (w?.toLowerCase() !== word.toLowerCase()) fail(`The BVH file has "${w ?? "nothing"}" where "${word}" belongs${at()}.`);
    p++;
  };
  const num = (what) => {
    const where = at();
    const v = Number(next(what));
    if (!Number.isFinite(v)) fail(`The BVH file has "${tokens[p - 1].t}" where ${what} belongs${where}.`);
    return v;
  };

  if (peek()?.toUpperCase() !== "HIERARCHY") fail("This is not a BVH file: it does not start with HIERARCHY.");
  p++;
  const joints = [];
  let channelCount = 0;
  const readJoint = (parent) => {
    const name = next("a joint name");
    const j = { name, parent, channels: [], offset: [0, 0, 0] };
    joints.push(j);
    expect("{");
    for (;;) {
      const w = peek()?.toUpperCase();
      if (w === "OFFSET") {
        p++;
        j.offset = [num("an offset"), num("an offset"), num("an offset")];
      } else if (w === "CHANNELS") {
        p++;
        const n = num("the number of channels");
        if (!(n >= 0 && n <= 6 && Number.isInteger(n))) fail(`Joint "${name}" has ${n} channels; a joint has at most 6${at()}.`);
        for (let k = 0; k < n; k++) {
          const where = at();
          const c = next("a channel name").match(/^([XYZ])(position|rotation)$/i);
          if (!c) fail(`Joint "${name}" has a channel "${tokens[p - 1].t}"; channels are X/Y/Z position or rotation${where}.`);
          j.channels.push({ pos: c[2].toLowerCase() === "position", axis: "XYZ".indexOf(c[1].toUpperCase()), index: channelCount++ });
        }
      } else if (w === "JOINT") {
        p++;
        readJoint(j);
      } else if (w === "END") {
        p++;
        expect("Site");
        expect("{");
        while (peek() && peek() !== "}") p++;
        expect("}");
      } else if (w === "}") {
        p++;
        return;
      } else fail(`The BVH file has "${peek() ?? "nothing"}" inside joint "${name}"${at()}.`);
    }
  };
  expect("ROOT");
  readJoint(null);
  if (peek()?.toUpperCase() === "ROOT") fail("The BVH file has more than one root joint; Second Life takes one, the hip.");
  expect("MOTION");
  expect("Frames:");
  const count = num("the number of frames");
  if (!(Number.isInteger(count) && count >= 1)) fail("The BVH file has no frames.");
  expect("Frame");
  expect("Time:");
  const frameTime = num("the frame time");
  if (!(frameTime > 0 && frameTime <= 10)) fail(`The BVH frame time is ${frameTime} seconds; it is above 0 (for example 0.033333 for 30 frames a second).`);
  const frames = [];
  for (let f = 0; f < count; f++) {
    const row = new Float64Array(channelCount);
    for (let c = 0; c < channelCount; c++) {
      if (p >= tokens.length) fail(`The BVH file says ${count} frames of ${channelCount} values but has ${f} whole frames.`);
      row[c] = num("a frame value");
    }
    frames.push(row);
  }
  return { joints, frames, frameTime };
}

// ---- BVH to .anim ----------------------------------------------------------------------------

/** A joint's rotation in a frame, in BVH axes: the rotation channels in the order they are listed. */
function frameRotation(joint, row) {
  let q = [0, 0, 0, 1];
  for (const c of joint.channels) if (!c.pos) q = qmul(q, qaxis(c.axis, row[c.index]));
  return q;
}
function framePosition(joint, row) {
  const v = [0, 0, 0];
  let any = false;
  for (const c of joint.channels) if (c.pos) {
    v[c.axis] = row[c.index];
    any = true;
  }
  return any ? v : null;
}

/** Keys that a straight blend between their neighbours gives back within tol are left out. */
function reduce(keys, tol, distance, blend) {
  if (keys.length <= 2) return keys;
  const out = [keys[0]];
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1], b = keys[i + 1], k = keys[i];
    const s = (k.t - a.t) / (b.t - a.t || 1);
    if (distance(blend(a.v, b.v, s), k.v) > tol) out.push(k);
  }
  out.push(keys[keys.length - 1]);
  return out;
}
const lerp = (a, b, s) => a.map((v, i) => v + (b[i] - v) * s);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * BVH bytes -> { anim (the .anim bytes), duration, frames, fps, joints, left, ... }.
 * options: priority, loop, loopIn, loopOut (seconds), easeIn, easeOut (seconds),
 * handPose (0..13), scale (metres per BVH unit, default inches), reduce (default true).
 */
export function bvhToAnim(bytes, options = {}, skeleton = null) {
  const bvh = parseBvh(bytes);
  const name = jointNames(skeleton);
  const root = bvh.joints[0];
  if (name(root.name) !== "mPelvis") fail(`The BVH root joint is "${root.name}"; Second Life wants the hip as the root (named hip or mPelvis).`);

  const used = new Map(); // bone -> BVH joint
  const left = [];
  for (const j of bvh.joints) {
    const bone = name(j.name);
    if (!bone) {
      left.push(j.name);
      continue;
    }
    if (used.has(bone)) fail(`Joints "${used.get(bone).name}" and "${j.name}" both animate ${bone}.`);
    if (!j.channels.some((c) => !c.pos) && !(bone === "mPelvis" && j.channels.length)) {
      left.push(j.name);
      continue;
    }
    j.bone = bone;
    used.set(bone, j);
  }

  const n = bvh.frames.length;
  const ft = bvh.frameTime;
  const scale = options.scale ?? INCH;
  // the first frame is the reference: frames 1.. are played, from time 0
  const played = n === 1 ? [0] : bvh.frames.map((_, i) => i).slice(1);
  const duration = Math.max((played.length - 1) * ft, n === 1 ? ft : 0) || ft;
  if (duration > MAX_DURATION) fail(`The animation is ${duration.toFixed(2)} seconds long (${n} frames at ${(1 / ft).toFixed(1)} a second, the first not played); Second Life takes at most ${MAX_DURATION}.`);
  const time = (f) => (n === 1 ? 0 : (f - 1) * ft);

  const ROT_MOVED = 0.002; // radians
  const POS_MOVED = 0.0005; // metres
  const rotTol = options.reduce === false ? -1 : 0.004;
  const posTol = options.reduce === false ? -1 : 0.001;
  const out = [];
  const still = [];
  let offsetClamped = false;
  for (const [bone, j] of used) {
    const isHip = bone === "mPelvis";
    const q0 = frameRotation(j, bvh.frames[0]);
    const p0 = isHip ? framePosition(j, bvh.frames[0]) : null;
    let moved = n === 1;
    let rot = [];
    let pos = [];
    let prev = null;
    for (const f of played) {
      const row = bvh.frames[f];
      let q = frameRotation(j, row);
      if (n > 1 && qangle(q, q0) > ROT_MOVED) moved = true;
      if (isHip) q = qmul(qinv(q0), q);
      let r = qnorm(rotToSL(q));
      if (prev && qdot(prev, r) < 0) r = r.map((v) => -v); // keep blends the short way round
      prev = r;
      rot.push({ t: time(f), v: r });
      if (p0) {
        const raw = framePosition(j, row);
        const d = [raw[0] - p0[0], raw[1] - p0[1], raw[2] - p0[2]];
        const v = vecToSL(qrot(qinv(q0), d)).map((x) => x * scale);
        if (v.some((x) => Math.abs(x) > MAX_OFFSET)) offsetClamped = true;
        pos.push({ t: time(f), v: v.map((x) => Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, x))) });
      }
    }
    const posMoved = pos.some((k) => Math.hypot(...k.v) > POS_MOVED);
    if (!moved && !posMoved) {
      still.push(bone);
      continue;
    }
    if (!posMoved) pos = [];
    rot = reduce(rot, rotTol, qangle, qslerp);
    pos = reduce(pos, posTol, dist, lerp);
    out.push({ name: bone, rot, pos });
  }
  if (!out.length) fail(`No joint moves after the first frame${n === 1 ? "" : " (the first frame is the reference pose and is not played: a pose needs two frames, the reference and the pose)"}.`);

  const settings = animSettings(options, duration, { priority: DEFAULT_PRIORITY, loop: false, easeIn: DEFAULT_EASE, easeOut: DEFAULT_EASE, handPose: DEFAULT_HAND_POSE, emote: "" });
  for (const j of out) j.priority = settings.priority;
  const anim = writeAnim({ ...settings, duration, joints: out });
  return {
    anim,
    format: "bvh",
    duration: +duration.toFixed(3),
    frames: n,
    fps: +(1 / ft).toFixed(2),
    joints: out.map((j) => j.name),
    ...(still.length ? { still } : {}),
    ...(left.length ? { left } : {}),
    ...(offsetClamped ? { warning: "The hip moves more than 5 m from where it starts; Second Life stops it at 5 m. Check options.scale (metres per BVH unit; BVH is read as inches)." } : {}),
    keys: out.reduce((s, j) => s + j.rot.length + j.pos.length, 0),
    ...summary(settings),
  };
}

/** The header settings: options over the defaults, checked as Second Life checks them. */
function animSettings(o, duration, base) {
  const s = { ...base };
  if (o.priority !== undefined) s.priority = o.priority;
  if (o.loop !== undefined) s.loop = !!o.loop;
  if (o.easeIn !== undefined) s.easeIn = o.easeIn;
  if (o.easeOut !== undefined) s.easeOut = o.easeOut;
  if (o.handPose !== undefined) s.handPose = o.handPose;
  s.loopIn = o.loopIn ?? (o.loop !== undefined || base.loopIn === undefined ? 0 : base.loopIn);
  s.loopOut = o.loopOut ?? (o.loop !== undefined || base.loopOut === undefined ? duration : base.loopOut);
  if (s.loopIn > duration || s.loopOut > duration) fail(`options.loopIn and loopOut are within the animation's ${duration.toFixed(3)} seconds.`);
  if (s.loopIn > s.loopOut) fail("options.loopIn comes before options.loopOut.");
  // as the viewer does: a one-shot animation's eases fit in it
  if (!s.loop && s.easeIn + s.easeOut > duration && duration > 0) {
    const k = duration / (s.easeIn + s.easeOut);
    s.easeIn *= k;
    s.easeOut *= k;
  }
  return s;
}

function summary(s) {
  return {
    priority: s.priority,
    loop: s.loop,
    ...(s.loop ? { loopIn: +s.loopIn.toFixed(3), loopOut: +s.loopOut.toFixed(3) } : {}),
    easeIn: +s.easeIn.toFixed(3),
    easeOut: +s.easeOut.toFixed(3),
    handPose: HAND_POSES[s.handPose] ?? s.handPose,
  };
}

// ---- writing and reading .anim ---------------------------------------------------------------

class Writer {
  constructor() {
    this.buf = new Uint8Array(1024);
    this.dv = new DataView(this.buf.buffer);
    this.n = 0;
  }
  room(k) {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k));
    b.set(this.buf);
    this.buf = b;
    this.dv = new DataView(b.buffer);
  }
  u8(v) { this.room(1); this.dv.setUint8(this.n, v); this.n += 1; }
  u16(v) { this.room(2); this.dv.setUint16(this.n, v, true); this.n += 2; }
  s32(v) { this.room(4); this.dv.setInt32(this.n, v, true); this.n += 4; }
  u32(v) { this.room(4); this.dv.setUint32(this.n, v, true); this.n += 4; }
  f32(v) { this.room(4); this.dv.setFloat32(this.n, v, true); this.n += 4; }
  str(s) { const b = new TextEncoder().encode(s); this.bytes(b); this.u8(0); }
  bytes(b) { this.room(b.length); this.buf.set(b, this.n); this.n += b.length; }
  done() { return this.buf.slice(0, this.n); }
}

const q16 = (v, lo, hi) => Math.round(((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 65535);

/**
 * An .anim from { priority, duration, emote, loopIn, loopOut, loop, easeIn,
 * easeOut, handPose, joints: [{ name, priority, rot: [{ t, v: quat }], pos: [{ t, v }] }
 * or { name, priority, raw }], constraints (raw bytes) }.
 */
export function writeAnim(a) {
  const w = new Writer();
  w.u16(1);
  w.u16(0);
  w.s32(a.priority);
  w.f32(a.duration);
  w.str(a.emote || "");
  w.f32(a.loopIn);
  w.f32(a.loopOut);
  w.s32(a.loop ? 1 : 0);
  w.f32(a.easeIn);
  w.f32(a.easeOut);
  w.u32(a.handPose);
  w.u32(a.joints.length);
  for (const j of a.joints) {
    w.str(j.name);
    w.s32(j.priority);
    if (j.raw) {
      w.bytes(j.raw);
      continue;
    }
    if (j.rot.length > MAX_KEYS || j.pos.length > MAX_KEYS) fail(`${j.name} has more than ${MAX_KEYS} keys.`);
    w.s32(j.rot.length);
    for (const k of j.rot) {
      let q = qnorm(k.v);
      if (q[3] < 0) q = q.map((x) => -x);
      w.u16(q16(k.t, 0, a.duration));
      for (let i = 0; i < 3; i++) w.u16(q16(q[i], -1, 1));
    }
    w.s32(j.pos.length);
    for (const k of j.pos) {
      w.u16(q16(k.t, 0, a.duration));
      for (let i = 0; i < 3; i++) w.u16(q16(k.v[i], -MAX_OFFSET, MAX_OFFSET));
    }
  }
  if (a.constraints) {
    w.s32(a.constraints.count);
    w.bytes(a.constraints.bytes);
  } else w.s32(0);
  return w.done();
}

/**
 * An .anim file read and checked: its header, joints (with each one's key bytes
 * kept as they are) and constraints. Throws AnimError with the reason.
 */
export function readAnim(bytes, skeleton = null) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  const need = (k, what) => {
    if (p + k > b.length) fail(`The .anim file ends early, in ${what}.`);
  };
  const u16 = (w) => { need(2, w); const v = dv.getUint16(p, true); p += 2; return v; };
  const s32 = (w) => { need(4, w); const v = dv.getInt32(p, true); p += 4; return v; };
  const u32 = (w) => { need(4, w); const v = dv.getUint32(p, true); p += 4; return v; };
  const f32 = (w) => { need(4, w); const v = dv.getFloat32(p, true); p += 4; return v; };
  const str = (w) => {
    let e = p;
    while (e < b.length && b[e] !== 0) e++;
    if (e >= b.length) fail(`The .anim file ends early, in ${w}.`);
    const s = new TextDecoder().decode(b.subarray(p, e));
    p = e + 1;
    return s;
  };
  if (b.length < 4) fail("This is not an .anim file: it is too short.");
  const version = u16("the version"), sub = u16("the version");
  if (version === 0 && sub === 1) fail("This .anim file is in the old format (version 0.1), which Second Life no longer takes. Export it again, or send the BVH.");
  if (version !== 1 || sub !== 0) fail(`This is not an .anim file (version ${version}.${sub}; Second Life's is 1.0).`);
  const a = {
    priority: s32("the priority"),
    duration: f32("the duration"),
    emote: str("the emote name"),
    loopIn: f32("the loop in point"),
    loopOut: f32("the loop out point"),
    loop: s32("the loop flag") !== 0,
    easeIn: f32("the ease in"),
    easeOut: f32("the ease out"),
    handPose: u32("the hand pose"),
    joints: [],
  };
  if (!(a.priority >= 0 && a.priority <= MAX_PRIORITY)) fail(`The .anim priority is ${a.priority}; it is 0..${MAX_PRIORITY}.`);
  if (!(a.duration >= 0 && a.duration <= MAX_DURATION)) fail(`The .anim is ${a.duration} seconds long; Second Life takes 0..${MAX_DURATION}.`);
  if (!(a.loopIn >= 0 && a.loopIn <= a.duration && a.loopOut >= 0 && a.loopOut <= a.duration)) fail(`The .anim loop points (${a.loopIn}, ${a.loopOut}) are not within its ${a.duration} seconds.`);
  if (!(a.easeIn >= 0 && a.easeOut >= 0 && Number.isFinite(a.easeIn) && Number.isFinite(a.easeOut))) fail("The .anim ease in and ease out are 0 or more seconds.");
  if (a.handPose >= HAND_POSES.length) fail(`The .anim hand pose is ${a.handPose}; it is 0..${HAND_POSES.length - 1}.`);
  const name = skeleton?.bones ? jointNames(skeleton) : null;
  const count = u32("the number of joints");
  if (count === 0) fail("The .anim file animates no joints.");
  if (count > 256) fail(`The .anim file says it animates ${count} joints.`);
  const unknown = [];
  for (let j = 0; j < count; j++) {
    const jn = str("a joint name");
    const priority = s32(`${jn}'s priority`);
    if (!(priority >= -1 && priority <= MAX_PRIORITY)) fail(`${jn}'s priority is ${priority}; it is -1..${MAX_PRIORITY}.`);
    const start = p;
    const nr = s32(`${jn}'s rotation keys`);
    if (!(nr >= 0 && nr <= MAX_KEYS)) fail(`${jn} has ${nr} rotation keys.`);
    need(nr * 8, `${jn}'s rotation keys`);
    p += nr * 8;
    const np = s32(`${jn}'s position keys`);
    if (!(np >= 0 && np <= MAX_KEYS)) fail(`${jn} has ${np} position keys.`);
    need(np * 8, `${jn}'s position keys`);
    p += np * 8;
    if (name && name(jn) !== jn) unknown.push(jn);
    a.joints.push({ name: jn, priority, rotKeys: nr, posKeys: np, raw: b.slice(start, p) });
  }
  if (unknown.length) fail(`The .anim file animates joints the avatar skeleton does not have: ${unknown.join(", ")}.`);
  let constraints = { count: 0, bytes: new Uint8Array(0) };
  if (p < b.length) {
    const nc = s32("the number of constraints");
    if (!(nc >= 0 && nc <= 10)) fail(`The .anim file says it has ${nc} constraints.`);
    need(nc * CONSTRAINT_SIZE, "the constraints");
    constraints = { count: nc, bytes: b.slice(p, p + nc * CONSTRAINT_SIZE) };
    p += nc * CONSTRAINT_SIZE;
  }
  a.constraints = constraints;
  return a;
}

/**
 * .anim bytes -> { anim, ... }: checked, and its settings changed when options
 * give them (priority, loop, loopIn, loopOut, easeIn, easeOut, handPose).
 */
export function checkAnim(bytes, options = {}, skeleton = null) {
  const a = readAnim(bytes, skeleton);
  const changes = ["priority", "loop", "loopIn", "loopOut", "easeIn", "easeOut", "handPose"].some((k) => options[k] !== undefined);
  let anim = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = a;
  if (changes) {
    s = animSettings(options, a.duration, a);
    // a new priority is every joint's, as the viewer's uploader sets it
    if (options.priority !== undefined) for (const j of a.joints) j.priority = s.priority;
    anim = writeAnim({ ...a, ...s, joints: a.joints, constraints: a.constraints });
  }
  return {
    anim,
    format: "anim",
    duration: +a.duration.toFixed(3),
    joints: a.joints.map((j) => j.name),
    keys: a.joints.reduce((n, j) => n + j.rotKeys + j.posKeys, 0),
    ...(a.constraints.count ? { constraints: a.constraints.count } : {}),
    ...(a.emote ? { emote: a.emote } : {}),
    ...(changes ? { changed: true } : {}),
    ...summary(s),
  };
}

/** BVH or .anim bytes, told apart by their first bytes. */
export function isBvh(bytes) {
  const head = new TextDecoder().decode(bytes.subarray(0, 64)).replace(/^﻿/, "").trimStart();
  return /^HIERARCHY\b/i.test(head);
}

export function toAnimation(bytes, options = {}, skeleton = null) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return isBvh(b) ? bvhToAnim(b, options, skeleton) : checkAnim(b, options, skeleton);
}
