// Draws particle systems (world/particles.js): camera-facing quads built on
// the CPU every frame, one mesh per emitter so each keeps its own texture
// and blend functions. Beams stretch from the emitter to each particle and
// ribbons join each particle to the one emitted before it, as in the
// desktop viewer.
import * as THREE from "three/webgpu";
import { PART_FLAG, PART_BLEND } from "../world/objects.js";
import { ParticleSource, ParticleBudget } from "../world/particles.js";

const NULL_ID = "00000000-0000-0000-0000-000000000000";
// particle colours are sRGB; vertex colours are linear
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

const BLEND = {
  [PART_BLEND.ONE]: THREE.OneFactor,
  [PART_BLEND.ZERO]: THREE.ZeroFactor,
  [PART_BLEND.DEST_COLOR]: THREE.DstColorFactor,
  [PART_BLEND.SOURCE_COLOR]: THREE.SrcColorFactor,
  [PART_BLEND.ONE_MINUS_DEST_COLOR]: THREE.OneMinusDstColorFactor,
  [PART_BLEND.ONE_MINUS_SOURCE_COLOR]: THREE.OneMinusSrcColorFactor,
  [PART_BLEND.DEST_ALPHA]: THREE.DstAlphaFactor,
  [PART_BLEND.SOURCE_ALPHA]: THREE.SrcAlphaFactor,
  [PART_BLEND.ONE_MINUS_DEST_ALPHA]: THREE.OneMinusDstAlphaFactor,
  [PART_BLEND.ONE_MINUS_SOURCE_ALPHA]: THREE.OneMinusSrcAlphaFactor,
};

let dotTexture = null;
/** The viewer's own soft dot, used when PSYS_SRC_TEXTURE isn't set. */
function defaultDot() {
  if (dotTexture) return dotTexture;
  const n = 32;
  const data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const dx = (x + 0.5) / n - 0.5, dy = (y + 0.5) / n - 0.5;
      const a = Math.max(0, 1 - Math.hypot(dx, dy) * 2);
      data.set([255, 255, 255, Math.round(255 * a * a)], (y * n + x) * 4);
    }
  }
  dotTexture = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  dotTexture.colorSpace = THREE.SRGBColorSpace;
  dotTexture.needsUpdate = true;
  return dotTexture;
}

export class ParticleRenderer {
  constructor({ scene, assets, maxParticles = 100 }) {
    this.scene = scene;
    this.assets = assets;
    this.budget = new ParticleBudget(maxParticles);
    this.views = new Map(); // entry key -> view
    this.group = new THREE.Group();
    this.group.name = "particles";
    scene.add(this.group);
    this.light = new THREE.Color(1, 1, 1); // what non-emissive particles are lit by
  }

  setMax(n) {
    this.budget.max = n;
  }

  get count() {
    return this.budget.count;
  }

  /** The object's particle system changed (or stopped: sys null). */
  set(key, sys) {
    let v = this.views.get(key);
    if (!sys) {
      // llParticleSystem([]): no new particles; the live ones play out
      if (v) v.stopped = true;
      return;
    }
    if (!v) {
      v = { src: new ParticleSource(sys, this.budget), mesh: null, cap: 0, imageId: null, blend: null, stopped: false };
      this.views.set(key, v);
    } else {
      v.src.setSystem(sys);
      v.stopped = false;
    }
    this.material(v);
  }

  remove(key) {
    const v = this.views.get(key);
    if (!v) return;
    v.src.clear();
    this.dispose(v);
    this.views.delete(key);
  }

  clear() {
    for (const k of [...this.views.keys()]) this.remove(k);
  }

  dispose(v) {
    if (!v.mesh) return;
    v.mesh.removeFromParent();
    v.mesh.geometry.dispose();
    v.mesh.material.dispose();
    v.mesh = null;
    v.cap = 0;
  }

  material(v) {
    const sys = v.src.sys;
    const part = sys.part;
    const blend = `${part.blendSrc}:${part.blendDst}:${part.flags & PART_FLAG.EMISSIVE}`;
    if (v.mesh && v.imageId === sys.imageId && v.blend === blend) return;
    v.imageId = sys.imageId;
    v.blend = blend;
    const mat = v.mesh?.material || new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    mat.blending = THREE.CustomBlending;
    mat.blendSrc = BLEND[part.blendSrc] ?? THREE.SrcAlphaFactor;
    mat.blendDst = BLEND[part.blendDst] ?? THREE.OneMinusSrcAlphaFactor;
    mat.blendSrcAlpha = THREE.OneFactor;
    mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    mat.map = defaultDot();
    if (sys.imageId && sys.imageId !== NULL_ID) {
      const t = this.assets.texture(sys.imageId, { priority: 8 });
      mat.map = t.state === "ready" ? t.texture : mat.map;
      if (t.state !== "ready") {
        const id = sys.imageId;
        this.assets.texture(id, {
          onReady: (te) => {
            if (v.imageId !== id) return;
            mat.map = te.texture;
            mat.needsUpdate = true;
          },
        });
      }
    }
    v.emissive = !!(part.flags & PART_FLAG.EMISSIVE);
    mat.needsUpdate = true;
    v.mat = mat;
  }

  ensureCapacity(v, n) {
    if (n <= v.cap && v.mesh) return;
    const cap = Math.max(16, 1 << Math.ceil(Math.log2(Math.max(1, n))));
    const old = v.mesh;
    const geo = new THREE.BufferGeometry();
    const pos = new THREE.BufferAttribute(new Float32Array(cap * 4 * 3), 3);
    const col = new THREE.BufferAttribute(new Float32Array(cap * 4 * 4), 4);
    const uv = new THREE.BufferAttribute(new Float32Array(cap * 4 * 2), 2);
    pos.setUsage(THREE.DynamicDrawUsage);
    col.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("position", pos);
    geo.setAttribute("color", col);
    geo.setAttribute("uv", uv);
    const idx = new Uint32Array(cap * 6);
    for (let i = 0; i < cap; i++) {
      idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
      uv.array.set([0, 0, 1, 0, 1, 1, 0, 1], i * 8);
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    const mesh = new THREE.Mesh(geo, v.mat);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 3;
    if (old) {
      old.removeFromParent();
      old.geometry.dispose();
    }
    v.mesh = mesh;
    v.cap = cap;
    this.group.add(mesh);
  }

  /**
   * Run every emitter for `dt` seconds and rebuild its quads. `locate(key)`:
   * { pos: THREE.Vector3, rot: THREE.Quaternion, target: THREE.Vector3|null,
   * emit } for the emitting object, or null when it is gone.
   */
  update(dt, camera, locate) {
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    const fwd = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 2);
    const camPos = camera.position;
    const tmp = new THREE.Vector3(), axis = new THREE.Vector3(), side = new THREE.Vector3();
    for (const [key, v] of this.views) {
      const at = locate(key, v.src.sys);
      if (!at) {
        this.remove(key);
        continue;
      }
      const src = { pos: [at.pos.x, at.pos.y, at.pos.z], rot: [at.rot.x, at.rot.y, at.rot.z, at.rot.w] };
      const tgt = at.target ? [at.target.x, at.target.y, at.target.z] : null;
      v.src.update(dt, src, tgt, at.emit && !v.stopped);
      if (v.stopped && !v.src.particles.length) {
        this.remove(key);
        continue;
      }
      const ps = v.src.particles;
      const f = v.src.sys.part.flags;
      const ribbon = !!(f & PART_FLAG.RIBBON);
      const beam = !!(f & PART_FLAG.BEAM);
      const n = ps.length;
      if (!n) {
        if (v.mesh) v.mesh.geometry.setDrawRange(0, 0);
        continue;
      }
      this.ensureCapacity(v, n);
      const geo = v.mesh.geometry;
      const P = geo.attributes.position.array, C = geo.attributes.color.array;
      const lit = v.emissive ? null : this.light;
      let q = 0;
      const quad = (ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, c) => {
        P.set([ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz], q * 12);
        const r = lin(c[0]) * (lit ? lit.r : 1), g = lin(c[1]) * (lit ? lit.g : 1), b = lin(c[2]) * (lit ? lit.b : 1);
        for (let k = 0; k < 4; k++) C.set([r, g, b, c[3]], q * 16 + k * 4);
        q++;
      };
      if (ribbon) {
        // a strip through the particles in the order they were emitted, facing the camera
        for (let i = 1; i < n; i++) {
          const a = ps[i - 1], b = ps[i];
          axis.set(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]);
          if (axis.lengthSq() < 1e-8) continue;
          tmp.set(a.pos[0] - camPos.x, a.pos[1] - camPos.y, a.pos[2] - camPos.z);
          side.crossVectors(axis, tmp).normalize();
          const wa = a.scale[0] / 2, wb = b.scale[0] / 2;
          quad(
            a.pos[0] - side.x * wa, a.pos[1] - side.y * wa, a.pos[2] - side.z * wa,
            a.pos[0] + side.x * wa, a.pos[1] + side.y * wa, a.pos[2] + side.z * wa,
            b.pos[0] + side.x * wb, b.pos[1] + side.y * wb, b.pos[2] + side.z * wb,
            b.pos[0] - side.x * wb, b.pos[1] - side.y * wb, b.pos[2] - side.z * wb,
            b.color,
          );
        }
      } else {
        for (const p of ps) {
          const [x, y, z] = p.pos;
          if (beam) {
            // from the emitter to the particle
            axis.set(x - src.pos[0], y - src.pos[1], z - src.pos[2]);
            tmp.set(x - camPos.x, y - camPos.y, z - camPos.z);
            side.crossVectors(axis, tmp).normalize().multiplyScalar(p.scale[0] / 2);
            quad(src.pos[0] - side.x, src.pos[1] - side.y, src.pos[2] - side.z, src.pos[0] + side.x, src.pos[1] + side.y, src.pos[2] + side.z, x + side.x, y + side.y, z + side.z, x - side.x, y - side.y, z - side.z, p.color);
            continue;
          }
          let rx = right.x, ry = right.y, rz = right.z, ux = up.x, uy = up.y, uz = up.z;
          if (f & PART_FLAG.FOLLOW_VELOCITY) {
            // the sprite's up turns to where the particle is heading (on screen)
            axis.set(p.vel[0], p.vel[1], p.vel[2]);
            axis.addScaledVector(fwd, -axis.dot(fwd));
            if (axis.lengthSq() > 1e-8) {
              axis.normalize();
              side.crossVectors(axis, fwd).normalize();
              ux = axis.x; uy = axis.y; uz = axis.z;
              rx = side.x; ry = side.y; rz = side.z;
            }
          }
          const sx = p.scale[0] / 2, sy = p.scale[1] / 2;
          quad(
            x - rx * sx - ux * sy, y - ry * sx - uy * sy, z - rz * sx - uz * sy,
            x + rx * sx - ux * sy, y + ry * sx - uy * sy, z + rz * sx - uz * sy,
            x + rx * sx + ux * sy, y + ry * sx + uy * sy, z + rz * sx + uz * sy,
            x - rx * sx + ux * sy, y - ry * sx + uy * sy, z - rz * sx + uz * sy,
            p.color,
          );
        }
      }
      geo.attributes.position.needsUpdate = true;
      geo.attributes.color.needsUpdate = true;
      geo.setDrawRange(0, q * 6);
    }
  }
}
