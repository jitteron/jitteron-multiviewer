// glTF (PBR) materials, as Second Life uses them since 2023.
//
// A face carries a material asset id in the object's render-material extra
// parameter (0x80). The asset is binary LLSD { data: "<glTF JSON>", type:
// "GLTF 2.0", version }. Per-face overrides arrive separately in
// GenericStreamingMessage (method 16757, LLSD notation):
//   { id: <local id>, te: [face, ...], od: [override, ...] }
// with these override keys (LLGLTFMaterial::applyOverrideLLSD):
//   tex: [base color, normal, metallic-roughness, emissive] texture ids
//   bc: base colour factor (rgba)   ec: emissive factor (rgb)
//   mf / rf: metallic / roughness factors
//   am: alpha mode (0 opaque, 1 blend, 2 mask)   ac: alpha cutoff
//   ds: double sided   ti: [{ o: offset, s: scale, r: rotation }] per texture slot
// When a face has a glTF material the desktop viewer ignores its legacy
// texture, colour, texture transform and legacy material.
import { fromBinary, fromNotation } from "../net/llsd.js";

export const GLTF_OVERRIDE_METHOD = 16757;
export const SLOT = { BASE: 0, NORMAL: 1, MR: 2, EMISSIVE: 3 };
export const GLTF_ALPHA = { OPAQUE: 0, BLEND: 1, MASK: 2 };
// An override that clears a texture (LLGLTFMaterial::GLTF_OVERRIDE_NULL_UUID)
export const OVERRIDE_NULL = "ffffffff-ffff-ffff-ffff-ffffffffffff";
// The empty material every viewer has: what a face gets when it is given PBR
// settings and has no material yet (BLANK_MATERIAL_ASSET_ID)
export const BLANK_MATERIAL = "968cbad0-4dad-d64e-71b5-72bf13ad051a";
const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const ALPHA_NAMES = { OPAQUE: GLTF_ALPHA.OPAQUE, BLEND: GLTF_ALPHA.BLEND, MASK: GLTF_ALPHA.MASK };

const identity = () => ({ offset: [0, 0], scale: [1, 1], rotation: 0 });

/** The material every glTF field defaults to. */
export function defaultGltfMaterial() {
  return {
    tex: [null, null, null, null],
    transforms: [identity(), identity(), identity(), identity()],
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    metallic: 1,
    roughness: 1,
    alphaMode: GLTF_ALPHA.OPAQUE,
    alphaCutoff: 0.5,
    doubleSided: false,
  };
}

const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const vec = (v, n, d) => (Array.isArray(v) && v.length >= n ? v.slice(0, n).map((x, i) => num(Number(x), d[i])) : d.slice());
const uuidOrNull = (s) => (typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s) && s !== NULL_UUID ? s.toLowerCase() : null);

/** Parse a glTF JSON document (the first material) into our material shape. */
export function parseGltfJson(json) {
  const g = typeof json === "string" ? JSON.parse(json) : json;
  const m = defaultGltfMaterial();
  const mat = g?.materials?.[0];
  if (!mat) return m;
  const image = (info) => {
    if (!info || typeof info.index !== "number") return null;
    const src = g.textures?.[info.index]?.source;
    return uuidOrNull(g.images?.[src]?.uri);
  };
  const transform = (info) => {
    const t = info?.extensions?.KHR_texture_transform;
    if (!t) return identity();
    return { offset: vec(t.offset, 2, [0, 0]), scale: vec(t.scale, 2, [1, 1]), rotation: num(t.rotation, 0) };
  };
  const pbr = mat.pbrMetallicRoughness || {};
  const slots = [pbr.baseColorTexture, mat.normalTexture, pbr.metallicRoughnessTexture, mat.emissiveTexture];
  slots.forEach((info, i) => {
    m.tex[i] = image(info);
    m.transforms[i] = transform(info);
  });
  m.baseColor = vec(pbr.baseColorFactor, 4, [1, 1, 1, 1]);
  m.emissive = vec(mat.emissiveFactor, 3, [0, 0, 0]);
  m.metallic = num(pbr.metallicFactor, 1);
  m.roughness = num(pbr.roughnessFactor, 1);
  m.alphaMode = ALPHA_NAMES[mat.alphaMode] ?? GLTF_ALPHA.OPAQUE;
  m.alphaCutoff = num(mat.alphaCutoff, 0.5);
  m.doubleSided = !!mat.doubleSided;
  return m;
}

/** Parse a material asset (binary LLSD wrapping glTF JSON). */
export function parseMaterialAsset(bytes) {
  const v = fromBinary(bytes).value;
  if (!v || typeof v.data !== "string") throw new Error("material asset has no glTF data");
  return parseGltfJson(v.data);
}

/** A copy of `base` with one face's override applied. */
export function applyOverride(base, od) {
  const m = structuredClone(base);
  if (!od || typeof od !== "object") return m;
  if (Array.isArray(od.tex)) {
    od.tex.forEach((id, i) => {
      if (i > 3 || id === null || id === undefined) return;
      m.tex[i] = String(id).toLowerCase() === OVERRIDE_NULL ? null : uuidOrNull(id) ?? m.tex[i];
    });
  }
  if (Array.isArray(od.bc)) m.baseColor = vec(od.bc, 4, m.baseColor);
  if (Array.isArray(od.ec)) m.emissive = vec(od.ec, 3, m.emissive);
  if (od.mf !== undefined) m.metallic = num(od.mf, m.metallic);
  if (od.rf !== undefined) m.roughness = num(od.rf, m.roughness);
  if (od.am !== undefined) m.alphaMode = [0, 1, 2].includes(od.am) ? od.am : m.alphaMode;
  if (od.ac !== undefined) m.alphaCutoff = num(od.ac, m.alphaCutoff);
  if (od.ds !== undefined) m.doubleSided = !!od.ds;
  if (Array.isArray(od.ti)) {
    od.ti.forEach((t, i) => {
      if (i > 3 || !t || typeof t !== "object") return;
      const cur = m.transforms[i];
      if (Array.isArray(t.o)) cur.offset = vec(t.o, 2, cur.offset);
      if (Array.isArray(t.s)) cur.scale = vec(t.s, 2, cur.scale);
      if (t.r !== undefined) cur.rotation = num(t.r, cur.rotation);
    });
  }
  return m;
}

/**
 * Parse a GenericStreamingMessage override payload. Returns
 * { localId, faces: Map(face -> override) }; a message lists every
 * overridden face of the object, so faces not in it have no override.
 */
export function parseOverrideMessage(data) {
  const v = fromNotation(data);
  const faces = new Map();
  const te = Array.isArray(v?.te) ? v.te : [];
  const od = Array.isArray(v?.od) ? v.od : [];
  te.forEach((face, i) => {
    if (Number.isInteger(face) && od[i] && typeof od[i] === "object") faces.set(face, od[i]);
  });
  return { localId: Number(v?.id), faces };
}

/**
 * A face UV with a glTF texture transform applied (KHR_texture_transform,
 * uv' = T * R * S * uv). Second Life evaluates it in glTF texture space,
 * which has V flipped relative to the mesh UVs, so flip around it.
 */
export function gltfTransformUV(u, v, t) {
  if (!t) return [u, v];
  const sx = t.scale[0] * u;
  const sy = t.scale[1] * (1 - v);
  const c = Math.cos(t.rotation), s = Math.sin(t.rotation);
  const rx = c * sx + s * sy;
  const ry = -s * sx + c * sy;
  return [rx + t.offset[0], 1 - (ry + t.offset[1])];
}

/** Loads material assets once; get(id) resolves to the parsed material or null. */
export class GltfMaterialStore {
  constructor(load) {
    this.load = load; // async (id) => Uint8Array
    this.cache = new Map(); // id -> { promise, value }
  }

  /**
   * The blank material is built into every viewer, not an asset the grid
   * serves (fetching it is refused): a face with it and an override draws the
   * override on the default material.
   */
  builtIn(id) {
    if (this.cache.has(id) || String(id).toLowerCase() !== BLANK_MATERIAL) return;
    const m = defaultGltfMaterial();
    this.cache.set(id, { value: m, promise: Promise.resolve(m) });
  }

  get(id) {
    this.builtIn(id);
    let e = this.cache.get(id);
    if (!e) {
      e = { value: undefined };
      e.promise = this.load(id)
        .then((bytes) => parseMaterialAsset(bytes))
        .catch((err) => {
          // no capability yet: forget the attempt so a later get() retries
          if (err.nocap) this.cache.delete(id);
          else console.debug("gltf material", id, err.message);
          return null;
        })
        .then((m) => {
          if (this.cache.get(id) === e) e.value = m;
          return m;
        });
      this.cache.set(id, e);
    }
    return e.promise;
  }

  /** The material if it is loaded (null if it failed), undefined while loading. */
  peek(id) {
    this.builtIn(id);
    return this.cache.get(id)?.value;
  }
}

// ---------------------------------------------------------------------------
// Writing overrides (the build tool's PBR tab; the MCP interface's object_material)
// ---------------------------------------------------------------------------
// A face's override goes to the region's ModifyMaterialParams capability as
// glTF JSON (LLGLTFMaterial::asJSON of an override material). It replaces the
// face's whole override, so a change is merged into the one the face has. In
// that JSON a value at its glTF default means "not overridden"; to override
// with the default itself the desktop viewer nudges the number by an epsilon,
// and flags alpha mode and double sided in "extras".
const EPS = 1.1920929e-7; // FLT_EPSILON
const ALPHA_WORDS = ["OPAQUE", "BLEND", "MASK"];
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const unit = (v) => Math.max(0, Math.min(1, Number(v) || 0));
/** The settings object_material takes for the four texture slots. */
export const PBR_TEXTURES = { baseColorTexture: SLOT.BASE, normalTexture: SLOT.NORMAL, metallicRoughnessTexture: SLOT.MR, emissiveTexture: SLOT.EMISSIVE };

/**
 * A face's override (the short keys above) with friendly settings merged in:
 * the four textures (an id, "none" for no texture, "default" for the
 * material's own), baseColor / emissiveColor [r, g, b] as seen (sRGB), alpha,
 * alphaMode ("opaque" | "blend" | "mask"), alphaCutoff, metallic, roughness,
 * doubleSided, and repeats / offset / rotation (degrees) for all four textures.
 */
export function editOverride(prev, x) {
  const od = prev && typeof prev === "object" ? structuredClone(prev) : {};
  for (const [key, slot] of Object.entries(PBR_TEXTURES)) {
    if (x[key] === undefined) continue;
    const tex = Array.from({ length: 4 }, (_, i) => (typeof od.tex?.[i] === "string" ? od.tex[i] : NULL_UUID));
    const v = String(x[key]).toLowerCase();
    tex[slot] = v === "none" ? OVERRIDE_NULL : v === "default" ? NULL_UUID : v;
    od.tex = tex;
  }
  if (x.baseColor || x.alpha !== undefined) {
    const bc = vec(od.bc, 4, [1, 1, 1, 1]);
    if (x.baseColor) x.baseColor.slice(0, 3).forEach((c, i) => (bc[i] = srgbToLinear(unit(c))));
    if (x.alpha !== undefined) bc[3] = unit(x.alpha);
    od.bc = bc;
  }
  if (x.emissiveColor) od.ec = x.emissiveColor.slice(0, 3).map((c) => srgbToLinear(unit(c)));
  if (x.metallic !== undefined) od.mf = unit(x.metallic);
  if (x.roughness !== undefined) od.rf = unit(x.roughness);
  if (x.alphaMode !== undefined) od.am = Math.max(0, ALPHA_WORDS.indexOf(String(x.alphaMode).toUpperCase()));
  if (x.alphaCutoff !== undefined) od.ac = unit(x.alphaCutoff);
  if (x.doubleSided !== undefined) od.ds = !!x.doubleSided;
  if (x.repeats || x.offset || x.rotation !== undefined) {
    od.ti = Array.from({ length: 4 }, (_, i) => {
      const t = od.ti?.[i] && typeof od.ti[i] === "object" ? { ...od.ti[i] } : {};
      if (x.repeats) t.s = x.repeats.slice(0, 2).map(Number);
      if (x.offset) t.o = x.offset.slice(0, 2).map(Number);
      if (x.rotation !== undefined) t.r = (Number(x.rotation) * Math.PI) / 180;
      return t;
    });
  }
  return od;
}

/** An override in the words editOverride takes (for object_get). */
export function describeOverride(od) {
  if (!od || typeof od !== "object") return null;
  const out = {};
  const r3 = (v) => Math.round(v * 1000) / 1000;
  for (const [key, slot] of Object.entries(PBR_TEXTURES)) {
    const id = typeof od.tex?.[slot] === "string" ? od.tex[slot].toLowerCase() : NULL_UUID;
    if (id !== NULL_UUID) out[key] = id === OVERRIDE_NULL ? "none" : id;
  }
  if (Array.isArray(od.bc)) {
    out.baseColor = od.bc.slice(0, 3).map((c) => r3(linearToSrgb(unit(c))));
    out.alpha = r3(num(Number(od.bc[3]), 1));
  }
  if (Array.isArray(od.ec)) out.emissiveColor = od.ec.slice(0, 3).map((c) => r3(linearToSrgb(unit(c))));
  if (od.mf !== undefined) out.metallic = r3(Number(od.mf));
  if (od.rf !== undefined) out.roughness = r3(Number(od.rf));
  if (od.am !== undefined) out.alphaMode = (ALPHA_WORDS[od.am] || "OPAQUE").toLowerCase();
  if (od.ac !== undefined) out.alphaCutoff = r3(Number(od.ac));
  if (od.ds !== undefined) out.doubleSided = !!od.ds;
  const t = Array.isArray(od.ti) ? od.ti.find((e) => e && typeof e === "object" && (e.s || e.o || e.r !== undefined)) : null;
  if (t) {
    if (t.s) out.repeats = t.s.map(r3);
    if (t.o) out.offset = t.o.map(r3);
    if (t.r !== undefined) out.rotation = r3((Number(t.r) * 180) / Math.PI);
  }
  return Object.keys(out).length ? out : null;
}

/** An override as the glTF JSON ModifyMaterialParams takes; "" when it overrides nothing (which clears the face's override). */
export function overrideToJson(od) {
  if (!od || typeof od !== "object") return "";
  const images = [], textures = [];
  const info = (slot) => {
    const id = typeof od.tex?.[slot] === "string" ? od.tex[slot].toLowerCase() : NULL_UUID;
    const t = od.ti?.[slot];
    const tr = t && typeof t === "object" ? { offset: vec(t.o, 2, [0, 0]), rotation: num(Number(t.r), 0), scale: vec(t.s, 2, [1, 1]) } : null;
    const moved = !!tr && (tr.offset[0] !== 0 || tr.offset[1] !== 0 || tr.rotation !== 0 || tr.scale[0] !== 1 || tr.scale[1] !== 1);
    if (id === NULL_UUID && !moved) return null;
    // a transform alone still needs an image: the null id leaves the texture as it is
    images.push({ uri: id });
    textures.push({ source: images.length - 1 });
    return { index: textures.length - 1, ...(moved ? { extensions: { KHR_texture_transform: tr } } : {}) };
  };
  const mat = {}, pbr = {}, extras = {};
  const put = (target, key, v) => v && (target[key] = v);
  put(pbr, "baseColorTexture", info(SLOT.BASE));
  put(mat, "normalTexture", info(SLOT.NORMAL));
  put(pbr, "metallicRoughnessTexture", info(SLOT.MR));
  put(mat, "emissiveTexture", info(SLOT.EMISSIVE));
  put(mat, "occlusionTexture", info(SLOT.MR)); // packed with metallic-roughness, as the desktop viewer writes it
  if (Array.isArray(od.bc)) {
    const bc = vec(od.bc, 4, [1, 1, 1, 1]);
    if (bc.every((c) => c === 1)) bc[3] -= EPS;
    pbr.baseColorFactor = bc;
  }
  if (od.mf !== undefined) pbr.metallicFactor = Number(od.mf) === 1 ? 1 - EPS : num(Number(od.mf), 1 - EPS);
  if (od.rf !== undefined) pbr.roughnessFactor = Number(od.rf) === 1 ? 1 - EPS : num(Number(od.rf), 1 - EPS);
  if (Array.isArray(od.ec)) {
    const ec = vec(od.ec, 3, [0, 0, 0]);
    if (ec.every((c) => c === 0)) ec[0] = EPS;
    mat.emissiveFactor = ec;
  }
  if (od.am === 1 || od.am === 2) mat.alphaMode = ALPHA_WORDS[od.am];
  else if (od.am !== undefined) extras.override_alpha_mode = true;
  if (od.ac !== undefined) mat.alphaCutoff = Number(od.ac) === 0.5 ? 0.5 - EPS : num(Number(od.ac), 0.5 - EPS);
  if (od.ds) mat.doubleSided = true;
  else if (od.ds !== undefined) extras.override_double_sided = true;
  if (Object.keys(pbr).length) mat.pbrMetallicRoughness = pbr;
  if (Object.keys(extras).length) mat.extras = extras;
  if (!Object.keys(mat).length) return "";
  return JSON.stringify({ asset: { version: "2.0" }, ...(images.length ? { images } : {}), materials: [mat], ...(textures.length ? { textures } : {}) });
}
