// Visual parameters ("shape sliders"): turn the bytes of AvatarAppearance into
// parameter weights, run driver params, and produce what the rig needs:
// per-mesh morph weights and per-bone scale/offset deltas.
//
// Transmission order: one byte per parameter of group 0 (tweakable) or 3
// (transmitted, not tweakable), ordered by parameter id.

/** The groups of shape sliders, in the order Edit Appearance shows them. */
export const SHAPE_GROUPS = ["body", "head", "eyes", "ears", "nose", "mouth", "chin", "torso", "legs"];

export const SEX_PARAM = 80; // "male": > 0.5 means male

function u8ToWeight(v, lo, hi) {
  const delta = hi - lo;
  const w = (v / 255) * delta + lo;
  return Math.abs(w) < delta / 255 ? 0 : w;
}

export class ShapeTable {
  constructor(params) {
    this.byId = new Map(); // id -> [defs] (one id can affect several meshes)
    for (const p of params) {
      if (!this.byId.has(p.id)) this.byId.set(p.id, []);
      this.byId.get(p.id).push(p);
    }
    this.transmitted = [...this.byId.entries()]
      .filter(([, defs]) => defs[0].group === 0 || defs[0].group === 3)
      .map(([id]) => id)
      .sort((a, b) => a - b);
    this.drivers = [...this.byId.values()].flat().filter((p) => p.kind === "driver").sort((a, b) => a.id - b.id);
    this.morphs = [...this.byId.values()].flat().filter((p) => p.kind === "morph");
    this.skeletal = [...this.byId.values()].flat().filter((p) => p.kind === "skeleton");
    // Params driven by the avatar-physics controllers are animated per frame
    // (see physics.js), so the static shape leaves them at rest.
    this.physicsDriven = new Set();
    for (const d of this.drivers) if (/_Physics_\w+_Controller$/.test(d.name)) for (const e of d.driven) this.physicsDriven.add(e.id);
  }

  param(name) {
    for (const defs of this.byId.values()) if (defs[0].name === name) return defs[0];
    return null;
  }

  /** Weights for every parameter id from the appearance bytes (defaults when absent). */
  weights(bytes) {
    const w = new Map();
    for (const [id, defs] of this.byId) w.set(id, defs[0].def);
    if (bytes && bytes.length) {
      const n = Math.min(bytes.length, this.transmitted.length);
      for (let i = 0; i < n; i++) {
        const id = this.transmitted[i];
        const d = this.byId.get(id)[0];
        w.set(id, u8ToWeight(bytes[i], d.min, d.max));
      }
    }
    // Drivers set the weights of the params they drive (two passes for chains)
    for (let pass = 0; pass < 2; pass++) {
      for (const d of this.drivers) {
        const input = w.get(d.id);
        for (const e of d.driven) {
          const target = this.byId.get(e.id)?.[0];
          if (!target) continue;
          w.set(e.id, drivenWeight(d, e, target, input));
        }
      }
    }
    return w;
  }

  /**
   * Resolve a full shape:
   *   morphs: Map(meshFile -> [{ name, weight }])
   *   bones:  Map(boneName -> { scale: [dx,dy,dz], offset: [dx,dy,dz] })
   */
  resolve(bytes) {
    const w = this.weights(bytes);
    const male = (w.get(SEX_PARAM) ?? 0) > 0.5;
    const sexOk = (p) => p.sex === "both" || !p.sex || (p.sex === "male") === male;
    const morphs = new Map();
    const bones = new Map();
    const addBone = (name, scale, offset, weight) => {
      let e = bones.get(name);
      if (!e) bones.set(name, (e = { scale: [0, 0, 0], offset: [0, 0, 0] }));
      for (let k = 0; k < 3; k++) {
        e.scale[k] += (scale?.[k] || 0) * weight;
        e.offset[k] += (offset?.[k] || 0) * weight;
      }
    };
    for (const p of this.morphs) {
      if (!sexOk(p) || this.physicsDriven.has(p.id)) continue;
      const weight = w.get(p.id) ?? 0;
      if (!weight) continue;
      if (p.mesh) {
        if (!morphs.has(p.mesh)) morphs.set(p.mesh, []);
        morphs.get(p.mesh).push({ name: p.name, weight });
      }
      for (const v of p.volumes || []) addBone(v.name, v.scale, v.pos, weight);
    }
    for (const p of this.skeletal) {
      if (!sexOk(p)) continue;
      const weight = w.get(p.id) ?? 0;
      if (!weight) continue;
      for (const b of p.bones) addBone(b.name, b.scale, b.offset, weight);
    }
    return { morphs, bones, male, weights: w };
  }
}

/** Piecewise-linear "trapezoid" mapping from a driver weight to a driven weight. */
export function drivenWeight(driver, e, target, input) {
  const dmin = target.min, dmax = target.max;
  if (input <= e.min1) return e.min1 === e.max1 && e.min1 <= driver.min ? dmax : dmin;
  if (input <= e.max1) return dmin + ((input - e.min1) / (e.max1 - e.min1)) * (dmax - dmin);
  if (input <= e.max2) return dmax;
  if (input <= e.min2) return dmax + ((input - e.max2) / (e.min2 - e.max2)) * (dmin - dmax);
  return e.max2 >= driver.max ? dmax : dmin;
}

/** Apply morph targets to a base mesh. Returns new position/normal arrays. */
export function morphMesh(base, morphList) {
  const pos = new Float32Array(base.coords);
  const nrm = new Float32Array(base.normals);
  for (const { name, weight } of morphList || []) {
    const m = base.morphs.get(name);
    if (!m) continue;
    for (let i = 0; i < m.indices.length; i++) {
      const v = m.indices[i] * 3;
      if (v + 2 >= pos.length) continue;
      pos[v] += m.coords[i * 3] * weight;
      pos[v + 1] += m.coords[i * 3 + 1] * weight;
      pos[v + 2] += m.coords[i * 3 + 2] * weight;
      nrm[v] += m.normals[i * 3] * weight;
      nrm[v + 1] += m.normals[i * 3 + 1] * weight;
      nrm[v + 2] += m.normals[i * 3 + 2] * weight;
    }
  }
  for (let v = 0; v < nrm.length; v += 3) {
    const l = Math.hypot(nrm[v], nrm[v + 1], nrm[v + 2]) || 1;
    nrm[v] /= l;
    nrm[v + 1] /= l;
    nrm[v + 2] /= l;
  }
  return { positions: pos, normals: nrm };
}
