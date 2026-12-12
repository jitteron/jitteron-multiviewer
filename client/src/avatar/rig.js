// System avatar: skeleton, skinned base meshes with baked textures, attachment
// points, rigged-mesh binding and keyframe animation playback.
//
// Space conventions (all Z up, X forward, Y left):
//   skin space  - where .llm vertices, skeleton pivots and rigged-mesh inverse
//                 bind matrices live; feet near z = 0, pelvis at z = 1.067
//   rig.root    - an Object3D at the avatar's feet; skin space is its local space
import * as THREE from "three/webgpu";
import { parseSkeleton, parseLLM, jointRenderList, BAKES, NO_BAKE, IMG_INVISIBLE } from "./formats.js";
import { ShapeTable, morphMesh } from "./shape.js";
import { AvatarPhysics } from "./physics.js";
import { bomAlpha } from "../render/materials.js";

export { BAKES };

export const DEFAULT_ANIMS = {
  stand: "2408fe9e-df1d-1d7d-f4ff-1384fa7b350f",
};

const PARTS = [
  { file: "avatar_head.llm", bake: "head" },
  { file: "avatar_upper_body.llm", bake: "upper" },
  { file: "avatar_lower_body.llm", bake: "lower" },
  { file: "avatar_eyelashes.llm", bake: "head" },
  { file: "avatar_hair.llm", bake: "hair" },
  { file: "avatar_skirt.llm", bake: "skirt", optional: true },
];

// LL composes Euler angles x first, then y, then z, which is three's "ZYX" order.
function eulerDeg(v) {
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(v[0] * THREE.MathUtils.DEG2RAD, v[1] * THREE.MathUtils.DEG2RAD, v[2] * THREE.MathUtils.DEG2RAD, "ZYX"));
}

/** Shared, load-once data for every avatar. */
export class CharacterLibrary {
  constructor() {
    this.ready = null;
    this.failed = false;
  }

  load() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const get = async (name, type) => {
        const r = await fetch(`/character/${name}`);
        if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
        return type === "text" ? r.text() : type === "json" ? r.json() : r.arrayBuffer();
      };
      const [skelXml, attach, params, eye, ...parts] = await Promise.all([
        get("avatar_skeleton.xml", "text"),
        get("attachment_points.json", "json"),
        get("visual_params.json", "json").catch(() => []),
        get("avatar_eye.llm"),
        ...PARTS.map((p) => get(p.file)),
      ]);
      this.skeleton = parseSkeleton(skelXml);
      this.attachPoints = attach;
      this.shapes = new ShapeTable(params);
      this.parts = PARTS.map((p, i) => {
        const llm = parseLLM(parts[i]);
        return { ...p, llm, ...this.buildPart(llm) };
      });
      this.eyeLLM = parseLLM(eye);
      this.eyeGeometry = this.geometryOf(this.eyeLLM);
      // bottom of the foot mesh below the foot joint (for standing on the ground)
      const footJoint = this.skeleton.bones.get("mFootLeft");
      let fz = 0;
      for (let b = footJoint; b; b = b.parent) fz += b.pos[2];
      // rest-pose numbers used to place the rig
      let foot = Infinity, top = -Infinity;
      for (const p of this.parts) {
        const pos = p.geometry.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          foot = Math.min(foot, pos.getZ(i));
          top = Math.max(top, pos.getZ(i));
        }
      }
      this.footZ = foot;
      this.height = top - foot;
      this.soleOffset = fz - foot;
      return this;
    })().catch((e) => {
      this.failed = true;
      console.warn("system avatar unavailable:", e.message);
      throw e;
    });
    return this.ready;
  }

  geometryOf(m) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(m.coords, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(m.texCoords, 2));
    g.setIndex(new THREE.BufferAttribute(m.faces, 1));
    g.computeBoundingSphere();
    return g;
  }

  buildPart(m) {
    const geometry = this.geometryOf(m);
    const list = jointRenderList(this.skeleton, m.jointNames);
    // "index.fraction" weights -> two influences
    const n = m.numVertices;
    const idx = new Uint16Array(n * 4);
    const wts = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) {
      const w = m.weights[v];
      const i = Math.min(list.length - 1, Math.floor(w));
      const f = w - Math.floor(w);
      const j = Math.min(list.length - 1, i + 1);
      idx[v * 4] = i;
      wts[v * 4] = 1 - f;
      idx[v * 4 + 1] = j;
      wts[v * 4 + 1] = f;
    }
    geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(idx, 4));
    geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(wts, 4));
    return { geometry, joints: list.map((e) => ({ name: e.bone.name, inverse: e.inverse })) };
  }

  resolve(name) {
    if (this.skeleton.bones.has(name)) return name;
    return this.skeleton.aliases.get(name) || null;
  }
}

const greyMaterial = () => new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.85 });

export class AvatarRig {
  constructor(lib, assets) {
    this.lib = lib;
    this.assets = assets;
    this.root = new THREE.Group();
    this.root.name = "avatar-rig";
    this.bones = new Map();
    this.restPos = new Map();
    this.restQuat = new Map();
    this.baseScale = new Map();
    this.basePos = new Map();
    this.hover = 0;
    this.bodyHeight = 1.9;
    this.shapeKey = null;
    this.attach = new Map();
    this.anims = new Map(); // id -> { anim, start }
    this.wanted = [];
    this.materials = new Map(); // bake name -> material
    this.bakeIds = {};
    this.bakeTex = {}; // bake name -> loaded texture entry
    this.bomMaterials = new Map(); // bake name -> Set(material) on Bakes-on-Mesh faces
    this.bodyMeshes = [];
    this.ownScale = new Map(); // bone name -> Vector3
    this.skins = []; // { skeleton, base: [Matrix4] } — inverse matrices before joint scale
    this.overrides = new Map(); // joint -> { pos, lockScale, owner } from rigged mesh
    this.overrideOwners = new Map(); // owner -> [joint names]
    this.pelvisFixups = new Map(); // owner -> pelvis offset
    this.dynamic = null; // physics deltas
    this.handWeights = new Map(); // morph name -> current weight
    this.handPose = 1;
    this.physics = lib.shapes ? new AvatarPhysics(lib.shapes) : null;
    this.scale = 1;
    this.buildSkeleton();
    this.buildBody();
  }

  buildSkeleton() {
    const make = (def, parent) => {
      const b = new THREE.Bone();
      b.name = def.name;
      b.position.set(def.pos[0], def.pos[1], def.pos[2]);
      b.quaternion.copy(eulerDeg(def.rot));
      // Joint scale is not inherited (as in the desktop viewer): bones keep a
      // three.js scale of 1, the scale goes into the skinning matrices, and
      // children's offsets are multiplied by their parent's scale.
      this.basePos.set(def.name, b.position.clone());
      this.baseScale.set(def.name, new THREE.Vector3(def.scale[0] || 1, def.scale[1] || 1, def.scale[2] || 1));
      this.restPos.set(def.name, b.position.clone());
      this.restQuat.set(def.name, b.quaternion.clone());
      this.bones.set(def.name, b);
      (parent || this.root).add(b);
      for (const c of def.children) make(c, b);
    };
    make(this.lib.skeleton.root, null);
    this.root.position.z = 0;
  }

  bone(name) {
    const n = this.lib.resolve(name);
    return (n && this.bones.get(n)) || null;
  }

  material(bake) {
    let m = this.materials.get(bake);
    if (!m) {
      m = greyMaterial();
      this.materials.set(bake, m);
    }
    return m;
  }

  buildBody() {
    for (const part of this.lib.parts) {
      const bones = part.joints.map((j) => this.bones.get(j.name));
      const inverses = part.joints.map((j) => new THREE.Matrix4().makeTranslation(j.inverse[0], j.inverse[1], j.inverse[2]));
      // own geometry per avatar (morphed positions/normals), sharing the rest
      const geo = new THREE.BufferGeometry();
      for (const [k, a] of Object.entries(part.geometry.attributes)) geo.setAttribute(k, a);
      geo.setIndex(part.geometry.index);
      const mesh = new THREE.SkinnedMesh(geo, this.material(part.bake));
      mesh.name = part.file;
      mesh.frustumCulled = false;
      this.root.add(mesh);
      const skeleton = new THREE.Skeleton(bones, inverses.map((m) => m.clone()));
      mesh.bind(skeleton, new THREE.Matrix4());
      this.skins.push({ skeleton, base: inverses });
      mesh.visible = !part.optional;
      mesh.userData.part = part;
      this.bodyMeshes.push(mesh);
    }
    // eyeballs are rigid meshes on the eye joints
    for (const name of ["mEyeLeft", "mEyeRight"]) {
      const geo = new THREE.BufferGeometry();
      for (const [k, a] of Object.entries(this.lib.eyeGeometry.attributes)) geo.setAttribute(k, a);
      geo.setIndex(this.lib.eyeGeometry.index);
      const eye = new THREE.Mesh(geo, this.material("eyes"));
      eye.name = name + "Ball";
      eye.userData.part = { llm: this.lib.eyeLLM, file: "avatar_eye.llm", eye: true };
      this.bones.get(name)?.add(eye);
      this.bodyMeshes.push(eye);
    }
    this.setShape(null);
  }

  /**
   * Apply visual parameters (the AvatarAppearance bytes; null = default shape):
   * morph the body meshes and distort the skeleton (bone scales and offsets).
   */
  setShape(bytes, hover = 0) {
    const key = bytes ? Array.from(bytes).join(",") : "default";
    this.hover = hover || 0;
    if (key !== this.shapeKey && this.lib.shapes) {
      this.shapeKey = key;
      const shape = this.lib.shapes.resolve(bytes);
      for (const m of this.bodyMeshes) {
        const part = m.userData.part;
        if (!part?.llm) continue;
        const r = morphMesh(part.llm, shape.morphs.get(part.file));
        // keep the shaped mesh; hand poses morph on top of it
        m.userData.shaped = r;
        // live buffers are copies: hand poses are re-applied on top of `shaped`
        m.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(r.positions), 3));
        m.geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(r.normals), 3));
        m.geometry.computeBoundingSphere();
      }
      m_handsDirty(this);
      this.shapeBones = shape.bones;
      this.male = shape.male;
      this.physics?.setShape(shape.weights, shape.male);
      this.applySkeleton();
    }
    this.place();
  }

  /**
   * Rest skeleton = defaults + shape distortions + rigged-mesh joint position
   * overrides + avatar-physics deltas. Joint scale is per joint; a child's
   * offset is multiplied by its parent's scale.
   */
  applySkeleton(copyPositions = true) {
    const dyn = this.dynamic;
    for (const [name] of this.bones) {
      const d = this.shapeBones?.get(name);
      const o = this.overrides.get(name);
      const pos = (o ? o.pos : this.basePos.get(name)).clone();
      const sc = this.baseScale.get(name).clone();
      if (d) {
        if (!(o && o.lockScale)) sc.add(new THREE.Vector3(d.scale[0], d.scale[1], d.scale[2]));
        if (!o) pos.add(new THREE.Vector3(d.offset[0], d.offset[1], d.offset[2]));
      }
      const x = dyn?.get(name);
      if (x) {
        sc.add(new THREE.Vector3(x.scale[0], x.scale[1], x.scale[2]));
        pos.add(new THREE.Vector3(x.offset[0], x.offset[1], x.offset[2]));
      }
      this.ownScale.set(name, sc);
      this.restPos.set(name, pos);
    }
    for (const [name, b] of this.bones) {
      const ps = b.parent && b.parent.isBone ? this.ownScale.get(b.parent.name) : null;
      const pos = this.restPos.get(name);
      if (ps) pos.multiply(ps);
      if (copyPositions) b.position.copy(pos);
    }
    for (const [point, g] of this.attach) this.placeAttachment(point, g);
    for (const e of this.skins) this.applyJointScale(e);
  }

  /** inverse = S(joint scale) * (base inverse): the joint's own scale applies to its skin only. */
  applyJointScale(entry) {
    entry.skeleton.bones.forEach((b, i) => {
      const sc = this.ownScale.get(b.name);
      const m = entry.skeleton.boneInverses[i].copy(entry.base[i]);
      if (sc) m.premultiply(new THREE.Matrix4().makeScale(sc.x, sc.y, sc.z));
    });
  }

  /** Height of the foot joint above the rig origin in the (shaped) rest pose. */
  footHeight() {
    let z = 0;
    for (let b = this.bones.get("mFootLeft"); b && b !== this.root; b = b.parent) z += this.restPos.get(b.name).z;
    return z;
  }

  /** Height of the pelvis joint above the rig origin in the (shaped) rest pose. */
  pelvisHeight() {
    let z = 0;
    for (let b = this.bones.get("mPelvis"); b && b !== this.root; b = b.parent) z += this.restPos.get(b.name).z;
    return z;
  }

  /**
   * Seated on an object (the avatar is a child of the seat): as in the desktop
   * viewer, the pelvis goes exactly on the avatar's position, which the simulator
   * has already worked out from the sit target. Standing placement (soles on the
   * bottom of the bounding box, hover height, rigged-mesh pelvis fixups) does not
   * apply; applying it lifted seated avatars by up to ~0.2 m plus their hover.
   */
  setSeated(seated) {
    seated = !!seated;
    if (seated === this.seated) return;
    this.seated = seated;
    this.place();
  }

  /** Put the soles at the bottom of the avatar's bounding box (plus hover); seated, the pelvis on the origin. */
  place() {
    if (this.seated) {
      this.root.position.set(0, 0, -this.pelvisHeight());
      return;
    }
    const sole = this.footHeight() - (this.lib.soleOffset || 0);
    let pelvisFix = 0;
    for (const o of this.pelvisFixups.values()) pelvisFix = Math.max(pelvisFix, o);
    this.root.position.set(0, 0, -this.bodyHeight / 2 - sole + this.hover + pelvisFix);
  }

  /** The simulator's avatar box height; the shape itself comes from setShape. */
  setBodySize(size) {
    this.bodyHeight = size?.[2] || 1.9;
    this.place();
  }

  // ---- appearance -------------------------------------------------------------
  /** `bakes` maps bake name -> texture id; `urlFor(name, id)` gives the fetch URL (appearance service) or null. */
  setBakes(bakes, urlFor) {
    for (const { name } of BAKES) {
      const id = bakes[name];
      if (this.bakeIds[name] === id) continue;
      this.bakeIds[name] = id;
      const mat = this.material(name);
      if (!id || NO_BAKE.has(id)) {
        mat.map = null;
        mat.color.set(0x9a9a9a);
        mat.needsUpdate = true;
        this.bakeTex[name] = null;
        for (const m of this.bomMaterials.get(name) || []) this.applyBom(m, null);
        continue;
      }
      const apply = (te) => {
        if (this.bakeIds[name] !== id) return;
        mat.map = te.texture;
        mat.color.set(0xffffff);
        mat.alphaTest = te.alpha === "none" ? 0 : 0.5;
        mat.needsUpdate = true;
        this.bakeTex[name] = te;
        for (const m of this.bomMaterials.get(name) || []) this.applyBom(m, te);
      };
      const e = this.assets.texture(id, { url: urlFor(name, id), priority: 3, onReady: apply });
      if (e.state === "ready") apply(e);
    }
    this.setBomHidden(this.bomHidden || new Set());
  }

  /**
   * Register a material of a Bakes-on-Mesh face; it follows this avatar's
   * bake. `fallback()` gives the default texture used while the bake is missing.
   */
  bindBom(name, material, fallback) {
    if (!this.bomMaterials.has(name)) this.bomMaterials.set(name, new Set());
    this.bomMaterials.get(name).add(material);
    material.userData.bomFallback = fallback;
    this.applyBom(material, this.bakeTex[name] || null);
  }

  applyBom(material, te) {
    material.userData.bomShowsFallback = !te;
    if (!te) {
      const fb = material.userData.bomFallback?.();
      material.map = fb ? fb.texture : null;
      material.alphaTest = 0;
      if (fb && fb.state !== "ready") {
        this.assets.texture(fb.id, {
          onReady: (x) => {
            if (material.userData.bomShowsFallback) {
              material.map = x.texture;
              material.needsUpdate = true;
            }
          },
        });
      }
      material.transparent = !!material.userData.faceAlpha;
      material.depthWrite = !material.transparent;
    } else {
      material.map = te.texture;
      // the face's alpha mode (legacy or glTF material) decides how the bake's alpha draws
      const a = bomAlpha(te.alpha, material.userData.bomAlpha || null);
      material.alphaTest = a.alphaTest;
      material.transparent = a.transparent || !!material.userData.faceAlpha;
      material.depthWrite = !material.transparent;
    }
    material.needsUpdate = true;
  }

  /** Re-apply the current bake to a Bakes-on-Mesh material (after its alpha mode is known). */
  refreshBom(name, material) {
    this.applyBom(material, this.bakeTex[name] || null);
  }

  /** System body parts are hidden while an attachment shows their bake through Bakes on Mesh. */
  setBomHidden(bakes) {
    this.bomHidden = bakes;
    for (const m of this.bodyMeshes) {
      const part = m.userData.part;
      if (!part) continue;
      const bake = part.eye ? "eyes" : part.bake;
      const optionalOk = !part.optional || (!!this.bakeIds[part.bake] && !NO_BAKE.has(this.bakeIds[part.bake]));
      m.visible = optionalOk && !bakes.has(bake) && this.bakeIds[bake] !== IMG_INVISIBLE;
    }
  }

  // ---- attachments ------------------------------------------------------------
  attachmentGroup(point) {
    let g = this.attach.get(point);
    if (g) return g;
    const info = this.lib.attachPoints[point];
    g = new THREE.Group();
    g.name = `attach ${point}`;
    const bone = (info && this.bone(info.joint)) || this.bones.get("mPelvis");
    g.userData.info = info;
    g.userData.bone = bone;
    this.placeAttachment(point, g);
    bone.add(g);
    this.attach.set(point, g);
    return g;
  }

  placeAttachment(point, g) {
    const info = g.userData.info;
    if (!info) return;
    const sc = this.ownScale.get(g.userData.bone.name);
    g.position.set(info.position[0], info.position[1], info.position[2]);
    if (sc) g.position.multiply(sc);
    g.quaternion.copy(eulerDeg(info.rotation));
  }

  /** Make a SkinnedMesh for a rigged mesh attachment driven by this skeleton. */
  bindRigged(geometry, materials, skin, owner) {
    this.addOverrides(skin, owner);
    const pelvis = this.bones.get("mPelvis");
    const bones = skin.jointNames.map((n) => this.bone(n) || pelvis);
    const inverses = skin.jointNames.map((_, i) => (skin.inverseBind[i] ? new THREE.Matrix4().fromArray(skin.inverseBind[i]) : new THREE.Matrix4()));
    const mesh = new THREE.SkinnedMesh(geometry, materials);
    mesh.frustumCulled = false;
    this.root.add(mesh);
    const skeleton = new THREE.Skeleton(bones, inverses.map((m) => m.clone()));
    mesh.bind(skeleton, skin.bindShape ? new THREE.Matrix4().fromArray(skin.bindShape) : new THREE.Matrix4());
    const entry = { skeleton, base: inverses };
    this.skins.push(entry);
    this.applyJointScale(entry);
    mesh.userData.unbind = () => {
      this.skins = this.skins.filter((x) => x !== entry);
      this.removeOverrides(owner);
    };
    return mesh;
  }

  /**
   * Joint position overrides: rigged mesh carrying "alternate" inverse bind
   * matrices moves the joints to the positions it was made for (the
   * translation of each alternate matrix is the joint's position relative to
   * its parent). The latest mesh wins for a joint; removing it restores.
   */
  addOverrides(skin, owner) {
    if (!owner || !skin) return;
    this.overrideOwners.delete(owner);
    const mine = new Map();
    (skin.altInverseBind || []).forEach((m, i) => {
      const name = this.lib.resolve(skin.jointNames[i]);
      if (!m || !name || name === "mRoot") return;
      const pos = new THREE.Vector3(m[12], m[13], m[14]);
      if (pos.distanceTo(this.basePos.get(name)) < 1e-4) return;
      mine.set(name, { pos, lockScale: !!skin.lockScale, owner });
    });
    if (mine.size) this.overrideOwners.set(owner, mine);
    if (skin.pelvisOffset) this.pelvisFixups.set(owner, skin.pelvisOffset);
    if (mine.size || skin.pelvisOffset) this.rebuildOverrides();
  }

  removeOverrides(owner) {
    const had = this.overrideOwners.delete(owner) | this.pelvisFixups.delete(owner);
    if (had) this.rebuildOverrides();
  }

  /** Later meshes win for a joint they share with earlier ones. */
  rebuildOverrides() {
    this.overrides.clear();
    for (const mine of this.overrideOwners.values()) for (const [n, o] of mine) this.overrides.set(n, o);
    this.applySkeleton();
    this.place();
  }

  // ---- animation --------------------------------------------------------------
  /** Replace the set of playing animations (ids from AvatarAnimation). */
  setAnimations(ids) {
    const want = new Set(ids && ids.length ? ids : [DEFAULT_ANIMS.stand]);
    this.wanted = [...want];
    const now = performance.now();
    for (const id of [...this.anims.keys()]) if (!want.has(id)) this.anims.delete(id);
    for (const id of want) {
      if (this.anims.has(id)) continue;
      const slot = { anim: null, start: now, order: now };
      this.anims.set(id, slot);
      this.assets.animation(id).then((anim) => {
        if (this.anims.get(id) !== slot || !anim) return;
        slot.anim = anim;
        slot.start = performance.now();
      });
    }
  }

  update(dt) {
    const now = performance.now();
    // avatar physics moves collision volumes
    if (this.physics?.active) {
      this.dynamic = this.physics.step(dt, this.bones);
      this.applySkeleton(false); // positions follow restPos through the animation blend below
    } else if (this.dynamic) {
      this.dynamic = null;
      this.applySkeleton();
    }
    // pick, for every joint, the channel of the highest-priority playing animation
    const rot = new Map(), pos = new Map();
    for (const slot of this.anims.values()) {
      const a = slot.anim;
      if (!a) continue;
      let t = (now - slot.start) / 1000;
      if (a.loop && a.loopOut > a.loopIn) {
        if (t > a.loopOut) t = a.loopIn + ((t - a.loopIn) % (a.loopOut - a.loopIn));
      } else t = Math.min(t, a.duration);
      for (const j of a.joints) {
        const pri = j.priority >= 0 ? j.priority : a.priority;
        if (j.rot.length) {
          const cur = rot.get(j.name);
          if (!cur || pri > cur.pri || (pri === cur.pri && slot.order > cur.order)) rot.set(j.name, { pri, order: slot.order, q: sampleRot(j.rot, t) });
        }
        if (j.pos.length) {
          const cur = pos.get(j.name);
          if (!cur || pri > cur.pri || (pri === cur.pri && slot.order > cur.order)) pos.set(j.name, { pri, order: slot.order, v: samplePos(j.pos, t) });
        }
      }
    }
    // Nothing loaded (yet, or no asset access): relaxed arms-down pose instead of the bind T-pose
    if (!rot.size) for (const [name, q] of FALLBACK_POSE) rot.set(name, { q });
    this.updateHands(dt);
    // ease every joint toward its target (implicit cross-fade between animations)
    const k = Math.min(1, dt * 10);
    const tmpQ = new THREE.Quaternion();
    const tmpV = new THREE.Vector3();
    for (const [name, b] of this.bones) {
      const r = rot.get(name);
      if (r) tmpQ.set(r.q[0], r.q[1], r.q[2], r.q[3]);
      else tmpQ.copy(this.restQuat.get(name));
      b.quaternion.slerp(tmpQ, k);
      const p = pos.get(name);
      const rest = this.restPos.get(name);
      if (p) {
        const ps = b.parent && b.parent.isBone ? this.ownScale.get(b.parent.name) : null;
        const v = animJointPosition(name, p.v, rest, ps);
        tmpV.set(v[0], v[1], v[2]);
      } else tmpV.copy(rest);
      b.position.lerp(tmpV, k);
    }
  }

  /** Hand pose of the highest-priority playing animation (relaxed by default). */
  currentHandPose() {
    let best = null;
    for (const slot of this.anims.values()) {
      const a = slot.anim;
      if (!a || !a.handPose) continue;
      if (!best || a.priority > best.a.priority || (a.priority === best.a.priority && slot.order > best.slot.order)) best = { a, slot };
    }
    return best ? best.a.handPose : 1;
  }

  /** Blend the hand-pose morphs of the upper body toward the current pose. */
  updateHands(dt) {
    const pose = this.currentHandPose();
    const target = HAND_POSES[pose] || "";
    let changed = this.handsDirty;
    this.handsDirty = false;
    const k = Math.min(1, dt * 6);
    for (const name of HAND_POSES) {
      if (!name) continue;
      const cur = this.handWeights.get(name) || 0;
      const goal = name === target ? 1 : 0;
      if (Math.abs(cur - goal) < 1e-3) {
        if (cur !== goal) {
          this.handWeights.set(name, goal);
          changed = true;
        }
        continue;
      }
      this.handWeights.set(name, cur + (goal - cur) * k);
      changed = true;
    }
    if (!changed) return;
    const upper = this.bodyMeshes.find((m) => m.userData.part?.file === "avatar_upper_body.llm");
    const shaped = upper?.userData.shaped;
    if (!shaped) return;
    const llm = upper.userData.part.llm;
    const pos = upper.geometry.attributes.position.array;
    const nrm = upper.geometry.attributes.normal.array;
    pos.set(shaped.positions);
    nrm.set(shaped.normals);
    for (const [name, w] of this.handWeights) {
      const m = w > 1e-3 && llm.morphs.get(name);
      if (!m) continue;
      for (let i = 0; i < m.indices.length; i++) {
        const v = m.indices[i] * 3;
        for (let c = 0; c < 3; c++) {
          pos[v + c] += m.coords[i * 3 + c] * w;
          nrm[v + c] += m.normals[i * 3 + c] * w;
        }
      }
    }
    upper.geometry.attributes.position.needsUpdate = true;
    upper.geometry.attributes.normal.needsUpdate = true;
  }

  dispose() {
    this.root.removeFromParent();
    for (const m of this.materials.values()) m.dispose();
  }
}

/**
 * Where an animation's position key puts a joint (local to its parent).
 * As in the desktop viewer the key is the joint's position, replacing its
 * rest position (Bento face poses key the default positions, e.g. the tongue
 * base at 0.039 m: added to the rest position it would stick out of the
 * mouth). The pelvis is the exception: its keys move it from where it stands.
 * The parent's joint scale applies, as it does to rest positions.
 *   key: [x, y, z]; rest: {x, y, z} (already scaled); parentScale: {x, y, z} or null
 */
export function animJointPosition(name, key, rest, parentScale) {
  const sx = parentScale ? parentScale.x : 1, sy = parentScale ? parentScale.y : 1, sz = parentScale ? parentScale.z : 1;
  const v = [key[0] * sx, key[1] * sy, key[2] * sz];
  if (name === "mPelvis") {
    v[0] += rest.x;
    v[1] += rest.y;
    v[2] += rest.z;
  }
  return v;
}

// Hand pose index (from the .anim header) -> morph name on the upper body
const HAND_POSES = ["", "Hands_Relaxed", "Hands_Point", "Hands_Fist", "Hands_Relaxed_L", "Hands_Point_L", "Hands_Fist_L", "Hands_Relaxed_R", "Hands_Point_R", "Hands_Fist_R", "Hands_Salute_R", "Hands_Typing", "Hands_Peace_R", "Hands_Spread_R"];

function m_handsDirty(rig) {
  rig.handsDirty = true;
}

const axisQ = (x, y, z, deg) => {
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(x, y, z), deg * THREE.MathUtils.DEG2RAD);
  return [q.x, q.y, q.z, q.w];
};
const FALLBACK_POSE = new Map([
  ["mShoulderLeft", axisQ(1, 0, 0, -78)],
  ["mShoulderRight", axisQ(1, 0, 0, 78)],
  ["mElbowLeft", axisQ(0, 0, 1, 12)],
  ["mElbowRight", axisQ(0, 0, 1, -12)],
]);

function sampleRot(keys, t) {
  if (t <= keys[0].t || keys.length === 1) return keys[0].q;
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i].t) {
      const a = keys[i - 1], b = keys[i];
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
      const q = new THREE.Quaternion(a.q[0], a.q[1], a.q[2], a.q[3]).slerp(new THREE.Quaternion(b.q[0], b.q[1], b.q[2], b.q[3]), f);
      return [q.x, q.y, q.z, q.w];
    }
  }
  return keys[keys.length - 1].q;
}

function samplePos(keys, t) {
  if (t <= keys[0].t || keys.length === 1) return keys[0].v;
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i].t) {
      const a = keys[i - 1], b = keys[i];
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
      return [a.v[0] + (b.v[0] - a.v[0]) * f, a.v[1] + (b.v[1] - a.v[1]) * f, a.v[2] + (b.v[2] - a.v[2]) * f];
    }
  }
  return keys[keys.length - 1].v;
}
