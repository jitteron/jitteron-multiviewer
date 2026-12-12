// Decoding of object updates: ObjectUpdate (full), ObjectUpdateCompressed,
// ImprovedTerseObjectUpdate, plus TextureEntry and ExtraParams blobs.
import { uuidFromBytes, NULL_UUID } from "../net/uuid.js";
import { bytesToString } from "../net/codec.js";

export const PCODE_PRIM = 9;

/** Object update flags (FLAGS_*) that tell this agent what it may do with an object. */
export const OBJ_UPDATE = { CREATE_SELECTED: 0x2, MODIFY: 0x4, COPY: 0x8, YOU_OWNER: 0x20, MOVE: 0x100 };

/**
 * Whether the agent owns the object. A full ObjectUpdate carries OwnerID only
 * when the object plays a sound (new prims arrive that way), so the update's
 * "you own it" flag counts first; compressed updates do carry the owner.
 */
export function ownedBy(o, agentId) {
  return !!(o.flags & OBJ_UPDATE.YOU_OWNER) || (!!o.ownerId && o.ownerId === agentId);
}
export const PCODE_AVATAR = 47;
export const PCODE_GRASS = 95;
export const PCODE_NEW_TREE = 111;
export const PCODE_PARTICLES = 143;
export const PCODE_TREE = 255;

// Volume parameter quantization (see llvolume.h in the viewer sources)
const CUT_Q = 0.00002;
const SCALE_Q = 0.01;
const SHEAR_Q = 0.01;
const TAPER_Q = 0.01;
const REV_Q = 0.015;
const HOLLOW_Q = 0.00002;

const s8 = (v) => (v > 127 ? v - 256 : v);

/** Turn raw path/profile message values into floats. */
export function volumeParamsFromRaw(r) {
  return {
    pathCurve: r.PathCurve,
    pathBegin: r.PathBegin * CUT_Q,
    pathEnd: (50000 - r.PathEnd) * CUT_Q,
    pathScaleX: (200 - r.PathScaleX) * SCALE_Q,
    pathScaleY: (200 - r.PathScaleY) * SCALE_Q,
    pathShearX: s8(r.PathShearX) * SHEAR_Q,
    pathShearY: s8(r.PathShearY) * SHEAR_Q,
    pathTwist: s8Signed(r.PathTwist) * SCALE_Q,
    pathTwistBegin: s8Signed(r.PathTwistBegin) * SCALE_Q,
    pathRadiusOffset: s8Signed(r.PathRadiusOffset) * SCALE_Q,
    pathTaperX: s8Signed(r.PathTaperX) * TAPER_Q,
    pathTaperY: s8Signed(r.PathTaperY) * TAPER_Q,
    pathRevolutions: r.PathRevolutions * REV_Q + 1,
    pathSkew: s8Signed(r.PathSkew) * SCALE_Q,
    profileCurve: r.ProfileCurve,
    profileBegin: r.ProfileBegin * CUT_Q,
    profileEnd: (50000 - r.ProfileEnd) * CUT_Q,
    profileHollow: r.ProfileHollow * HOLLOW_Q,
  };
}
// Signed fields arrive already signed (S8) from the template; compressed data gives raw bytes.
function s8Signed(v) {
  return v > 127 ? v - 256 : v;
}

export function quatFromVec3(x, y, z) {
  const t = 1 - (x * x + y * y + z * z);
  return [x, y, z, t > 0 ? Math.sqrt(t) : 0];
}

function u16ToFloat(u, lo, hi) {
  const v = (u / 65535) * (hi - lo) + lo;
  // snap tiny values to zero like the viewer does for quantized vectors
  const delta = (hi - lo) / 65535;
  return Math.abs(v) < delta ? 0 : v;
}

// ---------------------------------------------------------------------------
// Texture entry
// ---------------------------------------------------------------------------
function readFaceBits(b, st) {
  let bits = 0n;
  let any = false;
  for (;;) {
    if (st.p >= b.length) return { bits: 0n, done: true };
    const c = b[st.p++];
    any = true;
    bits = (bits << 7n) | BigInt(c & 0x7f);
    if (!(c & 0x80)) break;
  }
  return { bits, done: !any };
}

function forFaces(bits, fn) {
  let i = 0;
  while (bits) {
    if (bits & 1n) fn(i);
    bits >>= 1n;
    i++;
  }
}

/**
 * Decode a TextureEntry blob into { default, faces: Map<faceIndex, face> }.
 * Each section is a default value followed by (face-bitfield, value) pairs
 * terminated by a zero bitfield.
 */
export function parseTextureEntry(bytes, maxFaces = 45) {
  const base = {
    textureId: NULL_UUID,
    color: [1, 1, 1, 1],
    repeatU: 1,
    repeatV: 1,
    offsetU: 0,
    offsetV: 0,
    rotation: 0,
    bump: 0,
    shiny: 0,
    fullbright: false,
    mediaFlags: 0,
    texGen: 0,
    glow: 0,
    materialId: NULL_UUID,
  };
  const faces = [];
  for (let i = 0; i < maxFaces; i++) faces.push({ ...base, color: base.color.slice() });
  const te = { faces, hasData: false };
  if (!bytes || bytes.length < 16) return te;
  te.hasData = true;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const st = { p: 0 };

  const section = (size, read, apply) => {
    if (st.p + size > bytes.length) return false;
    const def = read(st.p);
    st.p += size;
    for (const f of faces) apply(f, def);
    for (;;) {
      const { bits } = readFaceBits(bytes, st);
      if (!bits) break;
      if (st.p + size > bytes.length) return false;
      const v = read(st.p);
      st.p += size;
      forFaces(bits, (i) => {
        if (i < faces.length) apply(faces[i], v);
      });
    }
    return true;
  };

  const ok =
    section(16, (p) => uuidFromBytes(bytes, p), (f, v) => (f.textureId = v)) &&
    section(4, (p) => [1 - bytes[p] / 255, 1 - bytes[p + 1] / 255, 1 - bytes[p + 2] / 255, 1 - bytes[p + 3] / 255], (f, v) => (f.color = v)) &&
    section(4, (p) => dv.getFloat32(p, true), (f, v) => (f.repeatU = v)) &&
    section(4, (p) => dv.getFloat32(p, true), (f, v) => (f.repeatV = v)) &&
    section(2, (p) => dv.getInt16(p, true) / 32767, (f, v) => (f.offsetU = v)) &&
    section(2, (p) => dv.getInt16(p, true) / 32767, (f, v) => (f.offsetV = v)) &&
    section(2, (p) => (dv.getInt16(p, true) / 32768) * Math.PI * 2, (f, v) => (f.rotation = v)) &&
    section(1, (p) => bytes[p], (f, v) => {
      f.bump = v & 0x1f;
      f.fullbright = !!(v & 0x20);
      f.shiny = (v >> 6) & 3;
    }) &&
    section(1, (p) => bytes[p], (f, v) => {
      f.mediaFlags = v;
      f.texGen = (v >> 1) & 3;
    }) &&
    section(1, (p) => bytes[p] / 255, (f, v) => (f.glow = v));
  if (ok && st.p < bytes.length) section(16, (p) => uuidFromBytes(bytes, p), (f, v) => (f.materialId = v));
  return te;
}

// ---------------------------------------------------------------------------
// Extra params
// ---------------------------------------------------------------------------
export const EP_FLEXIBLE = 0x10;
export const EP_LIGHT = 0x20;
export const EP_SCULPT = 0x30;
export const EP_LIGHT_IMAGE = 0x40;
export const EP_MESH = 0x60; // same layout as sculpt params; what Second Life sends for mesh objects (LLNetworkData::PARAMS_MESH)
export const EP_MESH_FLAGS = 0x70;
export const EP_RENDER_MATERIAL = 0x80;
export const EP_REFLECTION_PROBE = 0x90;
export const PROBE_FLAG = { BOX: 0x01, DYNAMIC: 0x02, MIRROR: 0x04 };

export const SCULPT_SPHERE = 1;
export const SCULPT_TORUS = 2;
export const SCULPT_PLANE = 3;
export const SCULPT_CYLINDER = 4;
export const SCULPT_MESH = 5;

export function parseExtraParams(bytes, pos = 0) {
  const out = {};
  if (!bytes || pos >= bytes.length) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes[pos++];
  out._raw = []; // every param as sent ({ type, data }), for copying objects
  for (let k = 0; k < n; k++) {
    if (pos + 6 > bytes.length) break;
    const type = dv.getUint16(pos, true);
    const size = dv.getUint32(pos + 2, true);
    pos += 6;
    const p = pos;
    pos += size;
    if (pos > bytes.length) break;
    out._raw.push({ type, data: bytes.slice(p, pos) });
    switch (type) {
      case EP_SCULPT:
      case EP_MESH:
        // Second Life sends mesh assets as PARAMS_MESH (0x60); a mesh entry wins over a sculpt one.
        if (size >= 17 && (type === EP_MESH || out.sculpt?.type !== SCULPT_MESH)) out.sculpt = { textureId: uuidFromBytes(bytes, p), type: bytes[p + 16] & 0x07, invert: !!(bytes[p + 16] & 0x40), mirror: !!(bytes[p + 16] & 0x80) };
        break;
      case EP_LIGHT:
        if (size >= 16)
          out.light = {
            color: [bytes[p] / 255, bytes[p + 1] / 255, bytes[p + 2] / 255, bytes[p + 3] / 255],
            radius: dv.getFloat32(p + 4, true),
            cutoff: dv.getFloat32(p + 8, true),
            falloff: dv.getFloat32(p + 12, true),
          };
        break;
      case EP_FLEXIBLE:
        out.flexible = true;
        break;
      case EP_LIGHT_IMAGE:
        // a projector: the light throws this texture (LLLightImageParams)
        if (size >= 28) out.lightImage = { textureId: uuidFromBytes(bytes, p), fov: dv.getFloat32(p + 16, true), focus: dv.getFloat32(p + 20, true), ambiance: dv.getFloat32(p + 24, true) };
        break;
      case EP_REFLECTION_PROBE:
        if (size >= 9) {
          const f = bytes[p + 8];
          out.reflectionProbe = { ambiance: dv.getFloat32(p, true), clipDistance: dv.getFloat32(p + 4, true), flags: f, box: !!(f & PROBE_FLAG.BOX), dynamic: !!(f & PROBE_FLAG.DYNAMIC), mirror: !!(f & PROBE_FLAG.MIRROR) };
        }
        break;
      case EP_RENDER_MATERIAL: {
        const cnt = bytes[p];
        const mats = [];
        for (let i = 0; i < cnt && p + 1 + i * 17 + 17 <= pos; i++) mats.push({ face: bytes[p + 1 + i * 17], id: uuidFromBytes(bytes, p + 2 + i * 17) });
        out.renderMaterials = mats;
        break;
      }
      default:
        break;
    }
  }
  out._end = pos;
  return out;
}

// ---------------------------------------------------------------------------
// Name values ("FirstName STRING RW SV Bob\n...")
// ---------------------------------------------------------------------------
export function parseNameValues(s) {
  const out = {};
  for (const line of String(s || "").split("\n")) {
    const m = line.match(/^(\S+)\s+\S+\s+\S+\s+\S+\s+(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

export function attachmentPointFromState(state) {
  return ((state & 0xf0) >> 4) | ((state & 0x0f) << 4);
}

// ---------------------------------------------------------------------------
// Full ObjectUpdate block
// ---------------------------------------------------------------------------
function readMotion(data) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const f = (o) => dv.getFloat32(o, true);
  const u = (o, lo, hi) => u16ToFloat(dv.getUint16(o, true), lo, hi);
  let o = 0;
  const res = {};
  switch (data.length) {
    case 76:
      res.collisionPlane = [f(0), f(4), f(8), f(12)];
      o = 16;
    // fallthrough
    case 60:
      res.position = [f(o), f(o + 4), f(o + 8)];
      res.velocity = [f(o + 12), f(o + 16), f(o + 20)];
      res.acceleration = [f(o + 24), f(o + 28), f(o + 32)];
      res.rotation = quatFromVec3(f(o + 36), f(o + 40), f(o + 44));
      res.angularVelocity = [f(o + 48), f(o + 52), f(o + 56)];
      break;
    case 48:
      res.collisionPlane = [f(0), f(4), f(8), f(12)];
      o = 16;
    // fallthrough
    case 32: {
      res.position = [u(o, -0.5 * 256, 1.5 * 256), u(o + 2, -0.5 * 256, 1.5 * 256), u(o + 4, -256, 3 * 256)];
      res.velocity = [u(o + 6, -256, 256), u(o + 8, -256, 256), u(o + 10, -256, 256)];
      res.acceleration = [u(o + 12, -256, 256), u(o + 14, -256, 256), u(o + 16, -256, 256)];
      const q = [u(o + 18, -1, 1), u(o + 20, -1, 1), u(o + 22, -1, 1), u(o + 24, -1, 1)];
      res.rotation = normQuat(q);
      res.angularVelocity = [u(o + 26, -256, 256), u(o + 28, -256, 256), u(o + 30, -256, 256)];
      break;
    }
    case 16: {
      const b = (k, lo, hi) => (data[k] / 255) * (hi - lo) + lo;
      res.position = [b(0, -0.5 * 256, 1.5 * 256), b(1, -0.5 * 256, 1.5 * 256), b(2, -256, 3 * 256)];
      res.velocity = [b(3, -256, 256), b(4, -256, 256), b(5, -256, 256)];
      res.acceleration = [b(6, -256, 256), b(7, -256, 256), b(8, -256, 256)];
      res.rotation = normQuat([b(9, -1, 1), b(10, -1, 1), b(11, -1, 1), b(12, -1, 1)]);
      res.angularVelocity = [b(13, -256, 256), b(14, -256, 256), b(15, -256, 256)];
      break;
    }
    default:
      break;
  }
  return res;
}

function normQuat(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

export function parseObjectUpdateBlock(b) {
  const motion = readMotion(b.ObjectData);
  const o = {
    localId: b.ID,
    fullId: b.FullID,
    parentId: b.ParentID,
    pcode: b.PCode,
    state: b.State,
    material: b.Material,
    clickAction: b.ClickAction,
    scale: b.Scale,
    crc: b.CRC,
    flags: b.UpdateFlags,
    ownerId: b.OwnerID,
    ...motion,
    volume: volumeParamsFromRaw(b),
    textureEntry: parseTextureEntry(b.TextureEntry),
    nameValues: parseNameValues(bytesToString(b.NameValue)),
    text: bytesToString(b.Text),
    textColor: b.TextColor && b.TextColor.length >= 4 ? [b.TextColor[0] / 255, b.TextColor[1] / 255, b.TextColor[2] / 255, 1 - b.TextColor[3] / 255] : null,
    mediaUrl: bytesToString(b.MediaURL),
    textureAnim: parseTextureAnim(b.TextureAnim),
    particles: parseParticleSystem(b.PSBlock),
    sound: b.Sound && b.Sound !== "00000000-0000-0000-0000-000000000000" ? { soundId: b.Sound, gain: b.Gain ?? 1, flags: b.Flags ?? 0, radius: b.Radius ?? 0 } : null,
    extra: parseExtraParams(b.ExtraParams),
    treeSpecies: b.PCode === PCODE_TREE || b.PCode === PCODE_NEW_TREE || b.PCode === PCODE_GRASS ? b.Data?.[0] ?? 0 : undefined,
  };
  return o;
}

// ---------------------------------------------------------------------------
// ObjectUpdateCompressed
// ---------------------------------------------------------------------------
export function parseCompressedObject(data) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 0;
  const u8 = () => data[p++];
  const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const v3 = () => [f32(), f32(), f32()];
  const uuid = () => { const v = uuidFromBytes(data, p); p += 16; return v; };
  const cstr = () => {
    let e = p;
    while (e < data.length && data[e] !== 0) e++;
    const s = new TextDecoder().decode(data.subarray(p, e));
    p = e + 1;
    return s;
  };

  const o = { compressed: true };
  o.fullId = uuid();
  o.localId = u32();
  o.pcode = u8();
  o.state = u8();
  o.crc = u32();
  o.material = u8();
  o.clickAction = u8();
  o.scale = v3();
  o.position = v3();
  const r = v3();
  o.rotation = quatFromVec3(r[0], r[1], r[2]);
  const flags = u32();
  o.ownerId = uuid();
  if (flags & 0x80) o.angularVelocity = v3();
  o.parentId = flags & 0x20 ? u32() : 0;
  if (flags & 0x02) o.treeSpecies = u8();
  else if (flags & 0x01) {
    const n = u32();
    p += n; // scratch pad
  }
  if (flags & 0x04) {
    o.text = cstr();
    const c = data.subarray(p, p + 4);
    o.textColor = [c[0] / 255, c[1] / 255, c[2] / 255, 1 - c[3] / 255];
    p += 4;
  } else o.text = "";
  o.mediaUrl = flags & 0x200 ? cstr() : "";
  o.particles = null;
  if (flags & 0x08) {
    o.particles = parseParticleSystem(data.subarray(p, p + PS_LEGACY_SIZE));
    p += PS_LEGACY_SIZE;
  }
  const extra = parseExtraParams(data, p);
  p = extra._end ?? p + 1;
  o.extra = extra;
  // attached sound (llLoopSound / llPlaySound); none means it stopped
  o.sound = null;
  if (flags & 0x10) {
    const soundId = uuid();
    o.sound = { soundId, gain: f32(), flags: u8(), radius: f32() };
  }
  o.nameValues = flags & 0x100 ? parseNameValues(cstr()) : {};
  o.volume = volumeParamsFromRaw({
    PathCurve: u8(),
    PathBegin: u16(),
    PathEnd: u16(),
    PathScaleX: u8(),
    PathScaleY: u8(),
    PathShearX: u8(),
    PathShearY: u8(),
    PathTwist: u8(),
    PathTwistBegin: u8(),
    PathRadiusOffset: u8(),
    PathTaperX: u8(),
    PathTaperY: u8(),
    PathRevolutions: u8(),
    PathSkew: u8(),
    ProfileCurve: u8(),
    ProfileBegin: u16(),
    ProfileEnd: u16(),
    ProfileHollow: u16(),
  });
  if (p + 4 <= data.length) {
    const len = u32();
    o.textureEntry = parseTextureEntry(data.subarray(p, p + len));
    p += len;
  } else o.textureEntry = parseTextureEntry(null);
  o.textureAnim = null;
  if (flags & 0x40 && p + 4 <= data.length) {
    const len = u32();
    o.textureAnim = parseTextureAnim(data.subarray(p, p + len));
    p += len;
  }
  // the newer particle block (glow, blend functions, ribbons) comes last
  if (flags & 0x400 && p < data.length) o.particles = parseParticleSystem(data.subarray(p), { sized: true }) || o.particles;
  return o;
}

/**
 * Undo a face's texture transform (repeats, offset, rotation, as baked into
 * the UVs in setFaces): texture coordinates back to surface coordinates.
 */
export function surfaceST([u, v], face) {
  const ru = face.repeatU || 1, rv = face.repeatV || 1;
  const uu = (u - 0.5 - (face.offsetU || 0)) / ru, vv = (v - 0.5 - (face.offsetV || 0)) / rv;
  const rot = face.rotation || 0;
  const cs = Math.cos(rot), sn = Math.sin(rot);
  return [uu * cs - vv * sn + 0.5, uu * sn + vv * cs + 0.5];
}

// llSetTextureAnim modes
export const TEXANIM = { ON: 0x01, LOOP: 0x02, REVERSE: 0x04, PING_PONG: 0x08, SMOOTH: 0x10, ROTATE: 0x20, SCALE: 0x40 };

/**
 * Where a texture animation is `elapsed` seconds after it was set, as the
 * desktop viewer works it out (LLViewerTextureAnim::animateTextures). Returns
 * what it drives, each null when the face's own value stays:
 * { offS, offT, scaleS, scaleT, rot }.
 */
export function textureAnimFrame(a, elapsed) {
  const m = a.mode;
  const numFrames = a.length ? a.length : Math.max(1, a.sizeX * a.sizeY);
  let full = numFrames;
  if (m & TEXANIM.PING_PONG) {
    if (m & TEXANIM.SMOOTH) full = 2 * numFrames;
    else if (m & TEXANIM.LOOP) full = Math.max(1, 2 * numFrames - 2);
    else full = Math.max(1, 2 * numFrames - 1);
  }
  let f = elapsed * a.rate;
  if (m & TEXANIM.LOOP) f = ((f % full) + full) % full;
  else f = Math.min(full - 1, f);
  if (!(m & TEXANIM.SMOOTH)) f = Math.floor(f + 0.01);
  if (m & TEXANIM.PING_PONG && f >= numFrames) f = m & TEXANIM.SMOOTH ? numFrames - (f - numFrames) : numFrames - 1.99 - (f - numFrames);
  if (m & TEXANIM.REVERSE) f = m & TEXANIM.SMOOTH ? numFrames - f : numFrames - 0.99 - f;
  f += a.start;
  if (!(m & TEXANIM.SMOOTH)) f = Math.round(f);
  const out = { offS: null, offT: null, scaleS: null, scaleT: null, rot: null };
  if (m & TEXANIM.ROTATE) out.rot = f;
  else if (m & TEXANIM.SCALE) out.scaleS = out.scaleT = f;
  else {
    let sS = 1, sT = 1, x = 0, y = 0;
    if (a.sizeX && a.sizeY) {
      sS = out.scaleS = 1 / a.sizeX;
      sT = out.scaleT = 1 / a.sizeY;
      x = f % a.sizeX;
      y = Math.trunc(f / a.sizeX);
    }
    out.offS = -0.5 + 0.5 * sS + x * sS;
    out.offT = 0.5 - 0.5 * sT - y * sT;
  }
  return out;
}

/** The TextureAnim block: { mode, face (-1 = all), sizeX, sizeY, start, length, rate }, or null when off. */
export function parseTextureAnim(bytes) {
  if (!bytes || bytes.length < 16) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mode = bytes[0];
  if (!(mode & TEXANIM.ON)) return null;
  return { mode, face: dv.getInt8(1), sizeX: bytes[2], sizeY: bytes[3], start: dv.getFloat32(4, true), length: dv.getFloat32(8, true), rate: dv.getFloat32(12, true) };
}

// ---------------------------------------------------------------------------
// ImprovedTerseObjectUpdate
// ---------------------------------------------------------------------------
export function parseTerseUpdate(data, teBytes) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 0;
  const o = { terse: true };
  o.localId = dv.getUint32(0, true);
  o.state = data[4];
  o.isAvatar = data[5] !== 0;
  p = 6;
  if (o.isAvatar) {
    o.collisionPlane = [dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true), dv.getFloat32(p + 12, true)];
    p += 16;
  }
  o.position = [dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true)];
  p += 12;
  const u = (lo, hi) => {
    const v = u16ToFloat(dv.getUint16(p, true), lo, hi);
    p += 2;
    return v;
  };
  o.velocity = [u(-128, 128), u(-128, 128), u(-128, 128)];
  o.acceleration = [u(-64, 64), u(-64, 64), u(-64, 64)];
  o.rotation = normQuat([u(-1, 1), u(-1, 1), u(-1, 1), u(-1, 1)]);
  o.angularVelocity = [u(-64, 64), u(-64, 64), u(-64, 64)];
  if (teBytes && teBytes.length > 4) o.textureEntry = parseTextureEntry(teBytes.subarray(4));
  return o;
}

// ---------------------------------------------------------------------------
// Encoding (for building): volume params and texture entries
// ---------------------------------------------------------------------------
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));

/** Inverse of volumeParamsFromRaw: floats -> message field values. */
export function volumeParamsToRaw(vp) {
  return {
    PathCurve: vp.pathCurve,
    ProfileCurve: vp.profileCurve,
    PathBegin: clampInt(vp.pathBegin / CUT_Q, 0, 50000),
    PathEnd: clampInt(50000 - vp.pathEnd / CUT_Q, 0, 50000),
    PathScaleX: clampInt(200 - vp.pathScaleX / SCALE_Q, 0, 255),
    PathScaleY: clampInt(200 - vp.pathScaleY / SCALE_Q, 0, 255),
    PathShearX: clampInt(vp.pathShearX / SHEAR_Q, -128, 127) & 0xff,
    PathShearY: clampInt(vp.pathShearY / SHEAR_Q, -128, 127) & 0xff,
    PathTwist: clampInt(vp.pathTwist / SCALE_Q, -128, 127),
    PathTwistBegin: clampInt(vp.pathTwistBegin / SCALE_Q, -128, 127),
    PathRadiusOffset: clampInt(vp.pathRadiusOffset / SCALE_Q, -128, 127),
    PathTaperX: clampInt(vp.pathTaperX / TAPER_Q, -128, 127),
    PathTaperY: clampInt(vp.pathTaperY / TAPER_Q, -128, 127),
    PathRevolutions: clampInt((vp.pathRevolutions - 1) / REV_Q, 0, 255),
    PathSkew: clampInt(vp.pathSkew / SCALE_Q, -128, 127),
    ProfileBegin: clampInt(vp.profileBegin / CUT_Q, 0, 50000),
    ProfileEnd: clampInt(50000 - vp.profileEnd / CUT_Q, 0, 50000),
    ProfileHollow: clampInt(vp.profileHollow / HOLLOW_Q, 0, 50000),
  };
}

function faceBits(faces) {
  // bitfield of face indices, written 7 bits per byte, most significant first
  let bits = 0n;
  for (const f of faces) bits |= 1n << BigInt(f);
  const groups = [];
  do {
    groups.unshift(Number(bits & 0x7fn));
    bits >>= 7n;
  } while (bits);
  return groups.map((g, i) => (i < groups.length - 1 ? g | 0x80 : g));
}

/**
 * Encode a texture entry from per-face settings (as produced by
 * parseTextureEntry). Face 0's values are the defaults; other faces that
 * differ are written as exceptions grouped by value.
 */
export function encodeTextureEntry(faces, numFaces = faces.length) {
  const out = [];
  const list = faces.slice(0, numFaces);
  const section = (size, get, write) => {
    const def = get(list[0]);
    write(def);
    const groups = new Map();
    list.forEach((f, i) => {
      if (i === 0) return;
      const v = get(f);
      const k = JSON.stringify(v);
      if (k === JSON.stringify(def)) return;
      if (!groups.has(k)) groups.set(k, { v, faces: [] });
      groups.get(k).faces.push(i);
    });
    for (const g of groups.values()) {
      out.push(...faceBits(g.faces));
      write(g.v);
    }
    out.push(0);
    void size;
  };
  const f32 = (v) => out.push(...new Uint8Array(new Float32Array([v]).buffer));
  const s16 = (v) => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, v, true);
    out.push(...b);
  };
  const uuid = (u) => {
    const h = String(u || NULL_UUID).replace(/-/g, "");
    for (let i = 0; i < 16; i++) out.push(parseInt(h.substr(i * 2, 2), 16) || 0);
  };
  section(16, (f) => f.textureId, uuid);
  section(4, (f) => f.color.map((c) => clampInt((1 - c) * 255, 0, 255)), (v) => out.push(...v));
  section(4, (f) => f.repeatU, f32);
  section(4, (f) => f.repeatV, f32);
  section(2, (f) => clampInt(f.offsetU * 32767, -32767, 32767), s16);
  section(2, (f) => clampInt(f.offsetV * 32767, -32767, 32767), s16);
  section(2, (f) => clampInt((f.rotation / (Math.PI * 2)) * 32768, -32768, 32767), s16);
  section(1, (f) => (f.bump & 0x1f) | (f.fullbright ? 0x20 : 0) | ((f.shiny & 3) << 6), (v) => out.push(v));
  section(1, (f) => f.mediaFlags & 0xff, (v) => out.push(v));
  section(1, (f) => clampInt(f.glow * 255, 0, 255), (v) => out.push(v));
  section(16, (f) => f.materialId || NULL_UUID, uuid);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Particle systems (llParticleSystem): LLPartSysData / LLPartData
// ---------------------------------------------------------------------------
export const PS_LEGACY_SIZE = 86; // system block (68) + legacy particle block (18)
const PS_SYS_SIZE = 68;
export const PART_FLAG = {
  INTERP_COLOR: 0x01,
  INTERP_SCALE: 0x02,
  BOUNCE: 0x04,
  WIND: 0x08,
  FOLLOW_SRC: 0x10,
  FOLLOW_VELOCITY: 0x20,
  TARGET_POS: 0x40,
  TARGET_LINEAR: 0x80,
  EMISSIVE: 0x100,
  BEAM: 0x200,
  RIBBON: 0x400,
  DATA_GLOW: 0x10000,
  DATA_BLEND: 0x20000,
};
export const PSRC_FLAG = { OBJ_REL: 0x01, USE_NEW_ANGLE: 0x02 };
export const PSRC_PATTERN = { DROP: 0x01, EXPLODE: 0x02, ANGLE: 0x04, ANGLE_CONE: 0x08, ANGLE_CONE_EMPTY: 0x10 };
// PSYS_PART_BF_*: what each blend function value means
export const PART_BLEND = { ONE: 0, ZERO: 1, DEST_COLOR: 2, SOURCE_COLOR: 3, ONE_MINUS_DEST_COLOR: 4, ONE_MINUS_SOURCE_COLOR: 5, DEST_ALPHA: 6, SOURCE_ALPHA: 7, ONE_MINUS_DEST_ALPHA: 8, ONE_MINUS_SOURCE_ALPHA: 9 };

/**
 * The particle system an object runs, or null when it has none. `sized`: the
 * newer layout, where the system and particle blocks each start with their
 * size (what a full ObjectUpdate's PSBlock holds when it isn't 86 bytes long).
 */
export function parseParticleSystem(bytes, { sized } = {}) {
  if (!bytes || bytes.length < PS_LEGACY_SIZE) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (sized === undefined) sized = bytes.length !== PS_LEGACY_SIZE;
  let p = 0;
  // LLDataPacker::unpackFixed
  const fixed = (intBits, fracBits, signed = false) => {
    const total = intBits + fracBits + (signed ? 1 : 0);
    let v;
    if (total <= 8) v = bytes[p++];
    else if (total <= 16) {
      v = dv.getUint16(p, true);
      p += 2;
    } else {
      v = dv.getUint32(p, true);
      p += 4;
    }
    v /= 1 << fracBits;
    if (signed) v -= 1 << intBits;
    return v;
  };
  const u8 = () => bytes[p++];
  const u32 = () => {
    const v = dv.getUint32(p, true);
    p += 4;
    return v;
  };
  const uuid = () => {
    const v = uuidFromBytes(bytes, p);
    p += 16;
    return v;
  };
  const vec = (i, f, s) => [fixed(i, f, s), fixed(i, f, s), fixed(i, f, s)];
  const rgba = () => {
    const c = [bytes[p] / 255, bytes[p + 1] / 255, bytes[p + 2] / 255, bytes[p + 3] / 255];
    p += 4;
    return c;
  };
  let partEnd = bytes.length;
  if (sized) {
    if (bytes.length < 8 + PS_SYS_SIZE) return null;
    const sysSize = dv.getInt32(p, true);
    p += 4;
    if (sysSize !== PS_SYS_SIZE) return null;
  }
  const sys = {};
  sys.crc = u32();
  sys.flags = u32();
  sys.pattern = u8();
  sys.maxAge = fixed(8, 8);
  sys.startAge = fixed(8, 8);
  sys.innerAngle = fixed(3, 5);
  sys.outerAngle = fixed(3, 5);
  sys.burstRate = Math.max(0.01, fixed(8, 8));
  sys.burstRadius = fixed(8, 8);
  sys.burstSpeedMin = fixed(8, 8);
  sys.burstSpeedMax = fixed(8, 8);
  sys.burstPartCount = u8();
  sys.angularVelocity = vec(8, 7, true);
  sys.accel = vec(8, 7, true);
  sys.imageId = uuid();
  sys.targetId = uuid();
  if (sized) {
    if (p + 4 > bytes.length) return null;
    const partSize = dv.getInt32(p, true);
    p += 4;
    partEnd = Math.min(bytes.length, p + partSize);
  }
  if (p + 18 > partEnd) return null;
  const part = {};
  part.flags = u32();
  part.maxAge = fixed(8, 8);
  part.startColor = rgba();
  part.endColor = rgba();
  part.startScale = [fixed(3, 5), fixed(3, 5)];
  part.endScale = [fixed(3, 5), fixed(3, 5)];
  part.startGlow = 0;
  part.endGlow = 0;
  part.blendSrc = PART_BLEND.SOURCE_ALPHA;
  part.blendDst = PART_BLEND.ONE_MINUS_SOURCE_ALPHA;
  if (sized) {
    if (part.flags & PART_FLAG.DATA_GLOW && p + 2 <= partEnd) {
      part.startGlow = u8() / 255;
      part.endGlow = u8() / 255;
    }
    if (part.flags & PART_FLAG.DATA_BLEND && p + 2 <= partEnd) {
      part.blendSrc = u8();
      part.blendDst = u8();
    }
  }
  sys.part = part;
  // a zero CRC is how the simulator says "no particles" (LLPartSysData::isNullPS)
  if (!sys.crc) return null;
  return sys;
}
