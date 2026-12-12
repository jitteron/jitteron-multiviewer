// Legacy (Blinn-Phong) materials: a texture entry can reference a material id
// whose parameters - most importantly the diffuse alpha mode and mask cutoff -
// come from the region's RenderMaterials capability. Requests are batched:
// a zlib-compressed binary-LLSD array of 16-byte ids, answered the same way.
import { zlibSync, unzlibSync } from "fflate";
import { toBinary, fromBinary } from "../net/llsd.js";
import { uuidToBytes, uuidFromBytes, NULL_UUID } from "../net/uuid.js";

export const ALPHA_MODE = { NONE: 0, BLEND: 1, MASK: 2, EMISSIVE: 3 };
const MULT = 10000; // materials store offsets/repeats/rotation as integers x 10000
const BATCH = 50;

export class MaterialManager {
  constructor(agent) {
    this.agent = agent;
    this.cache = new Map(); // id -> { promise, value }
    this.queue = new Set();
    this.timer = null;
  }

  /** Resolves to the material (or null). */
  get(id) {
    if (!id || id === NULL_UUID) return Promise.resolve(null);
    let e = this.cache.get(id);
    if (!e) {
      e = { value: undefined };
      e.promise = new Promise((res) => (e.resolve = res));
      this.cache.set(id, e);
      this.queue.add(id);
      if (!this.timer) this.timer = setTimeout(() => this.flush(), 100);
    }
    return e.promise;
  }

  peek(id) {
    return this.cache.get(id)?.value;
  }

  async flush() {
    this.timer = null;
    const cap = this.agent.region?.caps?.RenderMaterials;
    const ids = [...this.queue].slice(0, BATCH);
    for (const id of ids) this.queue.delete(id);
    if (this.queue.size) this.timer = setTimeout(() => this.flush(), 100);
    if (!cap) {
      for (const id of ids) this.settle(id, null);
      return;
    }
    try {
      const zipped = zlibSync(toBinary(ids.map((id) => uuidToBytes(id))));
      const res = await this.agent.caps.llsd(cap, { Zipped: zipped });
      const list = res?.Zipped ? fromBinary(unzlibSync(res.Zipped)).value : [];
      for (const m of list || []) {
        const id = m.ID instanceof Uint8Array ? uuidFromBytes(m.ID) : String(m.ID || "");
        this.settle(id, parseMaterial(m.Material || {}));
      }
    } catch (e) {
      console.debug("materials", e.message);
    }
    for (const id of ids) if (this.cache.get(id)?.value === undefined) this.settle(id, null);
  }

  settle(id, value) {
    const e = this.cache.get(id);
    if (!e || e.value !== undefined) return;
    e.value = value;
    e.resolve(value);
  }
}

/**
 * How a Bakes-on-Mesh face draws its avatar's bake. As in the desktop viewer
 * the face's own alpha mode decides (its legacy material, or its glTF
 * material): mesh bodies and heads use "mask" with a cutoff so alpha layers
 * cut them, "none" to stay whole, "blend" for soft layers (lashes, makeup).
 * Without a material a bake with alpha is masked at 0.5.
 *   bakeAlpha: the decoded bake's alpha class ("none" | "mask" | "blend")
 *   mat: { mode: ALPHA_MODE.*, cutoff: 0..1 } or null
 */
export function bomAlpha(bakeAlpha, mat) {
  if (!bakeAlpha || bakeAlpha === "none") return { alphaTest: 0, transparent: false };
  if (!mat) return { alphaTest: 0.5, transparent: false };
  switch (mat.mode) {
    case ALPHA_MODE.MASK:
      return { alphaTest: Math.max(0.001, mat.cutoff || 0), transparent: false };
    case ALPHA_MODE.BLEND:
      return { alphaTest: 0, transparent: true };
    default: // none / emissive: the bake's alpha is ignored
      return { alphaTest: 0, transparent: false };
  }
}

function parseMaterial(m) {
  const n = (k, d = 0) => (m[k] === undefined ? d : Number(m[k]));
  return {
    alphaMode: n("DiffuseAlphaMode", ALPHA_MODE.BLEND),
    alphaCutoff: n("AlphaMaskCutoff", 0) / 255,
    normalMap: m.NormMap || NULL_UUID,
    normalRepeat: [n("NormRepeatX", MULT) / MULT, n("NormRepeatY", MULT) / MULT],
    normalOffset: [n("NormOffsetX") / MULT, n("NormOffsetY") / MULT],
    normalRotation: n("NormRotation") / MULT,
    specularMap: m.SpecMap || NULL_UUID,
    specularColor: Array.isArray(m.SpecColor) ? m.SpecColor.map((c) => Number(c) / 255) : [1, 1, 1, 1],
    specularExp: n("SpecExp", 51),
    envIntensity: n("EnvIntensity", 0),
  };
}
