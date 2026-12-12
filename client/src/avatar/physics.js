// Avatar physics ("bounce"): each controller is a one-dimensional mass on a
// spring, pushed around by the acceleration of a joint (chest or pelvis) along
// one axis. Its position (0..1) drives the controller's "driven" params, whose
// volume morphs move and scale collision volumes (LEFT_PEC, BELLY, BUTT, ...)
// that mesh bodies are rigged to. Settings come from the avatar's physics
// wearable (transmitted visual params); with no physics worn MaxEffect is 0.
import * as THREE from "three/webgpu";

const MOTIONS = [
  { controller: "Breast_Physics_InOut_Controller", joint: "mChest", dir: [-1, 0, 0], part: "Breast", axis: "InOut" },
  { controller: "Breast_Physics_UpDown_Controller", joint: "mChest", dir: [0, 0, 1], part: "Breast", axis: "UpDown" },
  { controller: "Breast_Physics_LeftRight_Controller", joint: "mChest", dir: [0, -1, 0], part: "Breast", axis: "LeftRight" },
  { controller: "Butt_Physics_UpDown_Controller", joint: "mPelvis", dir: [0, 0, -1], part: "Butt", axis: "UpDown" },
  { controller: "Butt_Physics_LeftRight_Controller", joint: "mPelvis", dir: [0, -1, 0], part: "Butt", axis: "LeftRight" },
  { controller: "Belly_Physics_UpDown_Controller", joint: "mPelvis", dir: [0, 0, -1], part: "Belly", axis: "UpDown" },
];

const STEP_MAX = 0.05; // integration step (s)
const WORLD_TO_MODEL = 100; // joint motion is measured in centimetres
const TIME_SCALE = 30; // joint velocity/acceleration time scale
const ACCEL_SMOOTHING = 3;
const MAX_VELOCITY = 100;

export class AvatarPhysics {
  /** table: ShapeTable; weights: Map(id -> weight) of the avatar's current shape */
  constructor(table) {
    this.table = table;
    this.motions = [];
    for (const m of MOTIONS) {
      const ctl = table.param(m.controller);
      if (!ctl) continue;
      const driven = ctl.driven.map((d) => table.byId.get(d.id)?.[0]).filter(Boolean);
      const p = (suffix) => table.param(`${m.part}_Physics_${suffix}`);
      this.motions.push({
        ...m,
        ctl,
        driven,
        params: {
          mass: p("Mass"),
          gravity: p("Gravity"),
          drag: p("Drag"),
          spring: p(`${m.axis}_Spring`),
          gain: p(`${m.axis}_Gain`),
          damping: p(`${m.axis}_Damping`),
          maxEffect: p(`${m.axis}_Max_Effect`),
        },
        pos: 0.5,
        vel: 0,
        jointVel: 0,
        jointAcc: 0,
        lastWorld: null,
      });
    }
    this.weights = new Map();
    this.male = false;
  }

  setShape(weights, male) {
    this.weights = weights;
    this.male = male;
  }

  value(param, fallback) {
    if (!param) return fallback;
    return this.weights.get(param.id) ?? param.def;
  }

  /** Has any controller a non-zero max effect (i.e. physics worn)? */
  get active() {
    return this.motions.some((m) => this.value(m.params.maxEffect, 0) > 0 && (m.ctl.sex !== "female" || !this.male));
  }

  /**
   * Advance the simulation and return per-joint deltas from the driven
   * params' volume morphs: Map(name -> { scale: [..], offset: [..] }).
   */
  step(dt, bones) {
    const out = new Map();
    if (dt <= 0 || dt > 1) return out;
    const wp = new THREE.Vector3();
    const wq = new THREE.Quaternion();
    for (const m of this.motions) {
      if (m.ctl.sex === "female" && this.male) continue;
      const bone = bones.get(m.joint);
      if (!bone) continue;
      const maxEffect = this.value(m.params.maxEffect, 0);
      if (maxEffect <= 0 && m.pos === 0.5) continue;
      const mass = Math.max(0.01, this.value(m.params.mass, 0.2));
      const gravity = this.value(m.params.gravity, 0);
      const drag = this.value(m.params.drag, 0.15);
      const spring = this.value(m.params.spring, 0.1);
      const gain = this.value(m.params.gain, 10);
      const damping = this.value(m.params.damping, 0.05);

      bone.getWorldPosition(wp);
      bone.getWorldQuaternion(wq);
      const dir = new THREE.Vector3(...m.dir).applyQuaternion(wq).normalize();
      const toLocal = (v) => v.dot(dir);
      // joint velocity/acceleration along the motion axis
      const tdj = dt * TIME_SCALE;
      let jointVel = 0;
      if (m.lastWorld) jointVel = toLocal(wp.clone().sub(m.lastWorld).multiplyScalar(WORLD_TO_MODEL)) / tdj;
      const rawAcc = (jointVel - m.jointVel) / tdj;
      const jointAcc = rawAcc / ACCEL_SMOOTHING + (m.jointAcc * (ACCEL_SMOOTHING - 1)) / ACCEL_SMOOTHING;
      // where the user's slider puts the part at rest
      const c = m.ctl;
      const rest = ((this.weights.get(c.id) ?? c.def) - c.min) / (c.max - c.min);

      const steps = Math.floor(dt / STEP_MAX) + 1;
      const h = dt / steps;
      for (let i = 0; i < steps; i++) {
        const x = Math.min(1, Math.max(0, m.pos));
        const fSpring = -(x - rest) * spring;
        const fAccel = gain * jointAcc * mass;
        const fGravity = toLocal(new THREE.Vector3(0, 0, 1)) * gravity * mass;
        const fDamping = -damping * m.vel;
        const fDrag = 0.5 * drag * jointVel * jointVel * Math.sign(jointVel);
        const acc = (fAccel + fGravity + fSpring + fDamping + fDrag) / mass;
        let v = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, m.vel + acc * h));
        let nx = maxEffect === 0 ? rest : x + v * h;
        if ((nx < 0 && v < 0) || (nx > 1 && v > 0)) v = 0;
        if (!Number.isFinite(nx) || !Number.isFinite(v)) {
          nx = rest;
          v = 0;
        }
        m.vel = v;
        m.pos = nx;
      }
      m.jointVel = jointVel;
      m.jointAcc = jointAcc;
      m.lastWorld = wp.clone();

      // map 0..1 into the driven params' ranges, limited by max effect
      const p = Math.min(1, Math.max(0, m.pos));
      const lo = 0.5 - maxEffect / 2, hi = 0.5 + maxEffect / 2;
      const scaled = lo + (hi - lo) * p;
      for (const d of m.driven) {
        const w = d.min + (d.max - d.min) * scaled;
        for (const v of d.volumes || []) {
          let e = out.get(v.name);
          if (!e) out.set(v.name, (e = { scale: [0, 0, 0], offset: [0, 0, 0] }));
          for (let k = 0; k < 3; k++) {
            e.scale[k] += v.scale[k] * w;
            e.offset[k] += v.pos[k] * w;
          }
        }
      }
    }
    return out;
  }
}
