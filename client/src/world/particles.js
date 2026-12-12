// Particle simulation for llParticleSystem, after the desktop viewer
// (LLViewerPartSourceScript::update, LLViewerPartGroup::updateParticles).
// Plain arrays, no renderer: render/particles.js draws what this produces.
import { PART_FLAG, PSRC_PATTERN } from "./objects.js";

// rotate v by quaternion q ([x, y, z, w])
export function rotate(v, q) {
  const [x, y, z] = v;
  const [qx, qy, qz, qw] = q;
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
}

function quatMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [ax * bw + aw * bx + ay * bz - az * by, ay * bw + aw * by + az * bx - ax * bz, az * bw + aw * bz + ax * by - ay * bx, aw * bw - ax * bx - ay * by - az * bz];
}

function axisAngle(axis, angle) {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const s = Math.sin(angle / 2);
  return [(axis[0] / l) * s, (axis[1] / l) * s, (axis[2] / l) * s, Math.cos(angle / 2)];
}

const lerp = (a, b, t) => a + (b - a) * t;

/**
 * The shared particle budget (the viewer's "max particle count"): new
 * particles thin out once three quarters of it are in use and stop when it
 * is full, as LLViewerPartSim::shouldAddPart does.
 */
export class ParticleBudget {
  constructor(max = 100) {
    this.max = max;
    this.count = 0;
  }

  allow(random = Math.random) {
    if (this.count >= this.max) return false;
    const soft = this.max * 0.75;
    if (this.count > soft) return random() < (this.max - this.count) / (this.max - soft);
    return true;
  }
}

export class ParticleSource {
  /** `sys` is what parseParticleSystem returns. */
  constructor(sys, budget, { random = Math.random } = {}) {
    this.budget = budget;
    this.random = random;
    this.particles = [];
    this.serial = 0; // emission order, for ribbons
    this.setSystem(sys);
  }

  /** A new llParticleSystem call (a different CRC) restarts the system's age. */
  setSystem(sys) {
    if (this.sys && this.sys.crc === sys.crc) {
      this.sys = sys;
      return;
    }
    this.sys = sys;
    this.age = sys.startAge || 0;
    this.lastBurst = -Infinity;
    this.spin = [0, 0, 0, 1]; // PSYS_SRC_OMEGA turns the emitter over time
  }

  /** The system has run for its PSYS_SRC_MAX_AGE (0 = forever). */
  get expired() {
    return this.sys.maxAge > 0 && this.age > this.sys.maxAge;
  }

  get alive() {
    return !this.expired || this.particles.length > 0;
  }

  /**
   * Advance by `dt` seconds. `src`: { pos, rot } where the emitting object is
   * now (scene coordinates, quaternion); `target`: where PSYS_SRC_TARGET_KEY is
   * (null: the source itself); `emit`: false while out of draw distance.
   */
  update(dt, src, target = null, emit = true) {
    const sys = this.sys;
    const part = sys.part;
    this.age += dt;
    const w = sys.angularVelocity;
    const wl = Math.hypot(w[0], w[1], w[2]);
    if (wl > 0) this.spin = quatMul(this.spin, axisAngle(w, wl * dt));
    const tgt = target || src.pos;
    // existing particles
    const live = [];
    for (const p of this.particles) {
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.budget.count--;
        continue;
      }
      this.step(p, dt, src, tgt);
      live.push(p);
    }
    this.particles = live;
    // new ones, a burst every PSYS_SRC_BURST_RATE seconds
    if (!emit || this.expired || part.maxAge <= 0) return;
    const since = this.age - this.lastBurst;
    if (since < sys.burstRate) return;
    const bursts = Number.isFinite(since) ? Math.min(4, Math.floor(since / sys.burstRate)) : 1;
    this.lastBurst = Number.isFinite(since) ? this.lastBurst + bursts * sys.burstRate : this.age;
    for (let b = 0; b < bursts; b++) {
      for (let i = 0; i < sys.burstPartCount; i++) {
        if (!this.budget.allow(this.random)) return;
        this.particles.push(this.spawn(src));
        this.budget.count++;
      }
    }
  }

  spawn(src) {
    const sys = this.sys;
    const part = sys.part;
    const rnd = this.random;
    const speed = sys.burstSpeedMin + rnd() * (sys.burstSpeedMax - sys.burstSpeedMin);
    const follow = !!(part.flags & PART_FLAG.FOLLOW_SRC);
    const radius = follow ? 0 : sys.burstRadius; // following particles ignore the burst radius
    let dir = null;
    if (sys.pattern & PSRC_PATTERN.EXPLODE) {
      let l;
      do {
        dir = [rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1];
        l = Math.hypot(dir[0], dir[1], dir[2]);
      } while (l > 1 || l < 0.01);
      dir = [dir[0] / l, dir[1] / l, dir[2] / l];
    } else if (sys.pattern & (PSRC_PATTERN.ANGLE | PSRC_PATTERN.ANGLE_CONE | PSRC_PATTERN.ANGLE_CONE_EMPTY)) {
      let a = sys.innerAngle + rnd() * (sys.outerAngle - sys.innerAngle);
      if (rnd() < 0.5) a = -a;
      // tilt from the emitter's +Z around X; a cone then turns that around Z
      dir = [0, -Math.sin(a), Math.cos(a)];
      if (!(sys.pattern & PSRC_PATTERN.ANGLE)) {
        const t = rnd() * Math.PI * 2;
        dir = [dir[0] * Math.cos(t) - dir[1] * Math.sin(t), dir[0] * Math.sin(t) + dir[1] * Math.cos(t), dir[2]];
      }
      dir = rotate(dir, quatMul(src.rot || [0, 0, 0, 1], this.spin));
    }
    const off = dir ? [dir[0] * radius, dir[1] * radius, dir[2] * radius] : [0, 0, 0];
    if (part.flags & PART_FLAG.BOUNCE && off[2] < 0) off[2] = 0; // born on the bounce plane, not under it
    const vel = dir ? [dir[0] * speed, dir[1] * speed, dir[2] * speed] : [0, 0, 0];
    return {
      id: this.serial++,
      age: 0,
      maxAge: part.maxAge,
      off, // from the source, for particles that follow it
      pos: [src.pos[0] + off[0], src.pos[1] + off[1], src.pos[2] + off[2]],
      vel,
      color: part.startColor.slice(),
      scale: part.startScale.slice(),
      glow: part.startGlow,
    };
  }

  step(p, dt, src, tgt) {
    const sys = this.sys;
    const part = sys.part;
    const f = part.flags;
    const a = sys.accel;
    p.vel[0] += a[0] * dt;
    p.vel[1] += a[1] * dt;
    p.vel[2] += a[2] * dt;
    if (f & PART_FLAG.TARGET_POS && !(f & PART_FLAG.TARGET_LINEAR)) {
      // steer toward a velocity that arrives at the target as the particle dies
      const remaining = Math.max(0.01, p.maxAge - p.age);
      const s = Math.min(0.1, Math.max(0, dt / remaining)) * 5;
      for (let k = 0; k < 3; k++) p.vel[k] = p.vel[k] * (1 - s) + s * ((tgt[k] - p.pos[k]) / remaining);
    }
    if (f & PART_FLAG.TARGET_LINEAR) {
      const t = p.age / p.maxAge;
      for (let k = 0; k < 3; k++) p.pos[k] = lerp(src.pos[k], tgt[k], t);
    } else if (f & PART_FLAG.FOLLOW_SRC) {
      for (let k = 0; k < 3; k++) {
        p.off[k] += p.vel[k] * dt;
        p.pos[k] = src.pos[k] + p.off[k];
      }
    } else {
      for (let k = 0; k < 3; k++) p.pos[k] += p.vel[k] * dt;
    }
    if (f & PART_FLAG.BOUNCE && p.pos[2] < src.pos[2]) {
      // bounces off the plane at the emitter's height
      p.pos[2] = src.pos[2];
      if (f & PART_FLAG.FOLLOW_SRC) p.off[2] = 0;
      p.vel[2] = Math.abs(p.vel[2]);
    }
    const t = p.age / p.maxAge;
    if (f & PART_FLAG.INTERP_COLOR) for (let k = 0; k < 4; k++) p.color[k] = lerp(part.startColor[k], part.endColor[k], t);
    if (f & PART_FLAG.INTERP_SCALE) for (let k = 0; k < 2; k++) p.scale[k] = lerp(part.startScale[k], part.endScale[k], t);
    p.glow = lerp(part.startGlow, part.endGlow, t);
  }

  /** Give the particles back to the budget (the object went away). */
  clear() {
    this.budget.count -= this.particles.length;
    this.particles = [];
  }
}
