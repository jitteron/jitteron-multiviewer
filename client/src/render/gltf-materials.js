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
const OVERRIDE_NULL = "ffffffff-ffff-ffff-ffff-ffffffffffff";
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

  get(id) {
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
    return this.cache.get(id)?.value;
  }
}
