import { test } from "node:test";
import assert from "node:assert/strict";

const { parseParticleSystem, parseExtraParams, PART_FLAG, PSRC_PATTERN, PART_BLEND, EP_LIGHT_IMAGE, EP_REFLECTION_PROBE, PS_LEGACY_SIZE } = await import("../client/src/world/objects.js");
const { ParticleSource, ParticleBudget, rotate } = await import("../client/src/world/particles.js");

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

/** Pack a particle system as the simulator does (LLPartSysData::pack). */
function packSystem(sys, part, { sized = false } = {}) {
  const out = [];
  const u8 = (v) => out.push(v & 0xff);
  const u16 = (v) => {
    v = Math.round(v);
    out.push(v & 0xff, (v >> 8) & 0xff);
  };
  const u32 = (v) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const fx = (v, frac) => u16(v * (1 << frac));
  const fx8 = (v, frac) => u8(Math.round(v * (1 << frac)));
  const sfx = (v) => u16((v + 256) * 128); // signed 8.7
  const uuid = (b) => {
    for (let i = 0; i < 16; i++) out.push(b);
  };
  if (sized) u32(68);
  u32(sys.crc);
  u32(sys.flags || 0);
  u8(sys.pattern);
  fx(sys.maxAge || 0, 8);
  fx(sys.startAge || 0, 8);
  fx8(sys.innerAngle || 0, 5);
  fx8(sys.outerAngle || 0, 5);
  fx(sys.burstRate, 8);
  fx(sys.burstRadius || 0, 8);
  fx(sys.speedMin || 0, 8);
  fx(sys.speedMax || 0, 8);
  u8(sys.count);
  for (const v of sys.omega || [0, 0, 0]) sfx(v);
  for (const v of sys.accel || [0, 0, 0]) sfx(v);
  uuid(0x11);
  uuid(0x00);
  const partStart = out.length;
  if (sized) u32(0); // size, patched below
  u32(part.flags);
  fx(part.maxAge, 8);
  for (const c of [...part.startColor, ...part.endColor]) u8(Math.round(c * 255));
  for (const v of [...part.startScale, ...part.endScale]) fx8(v, 5);
  if (sized && part.flags & PART_FLAG.DATA_GLOW) out.push(Math.round(part.glow[0] * 255), Math.round(part.glow[1] * 255));
  if (sized && part.flags & PART_FLAG.DATA_BLEND) out.push(part.blend[0], part.blend[1]);
  const bytes = new Uint8Array(out);
  if (sized) new DataView(bytes.buffer).setInt32(partStart, bytes.length - partStart - 4, true);
  return bytes;
}

const SYS = { crc: 1234, pattern: PSRC_PATTERN.EXPLODE, burstRate: 0.5, burstRadius: 1, speedMin: 1, speedMax: 2, count: 5, accel: [0, 0, -1] };
const PART = { flags: PART_FLAG.INTERP_COLOR | PART_FLAG.INTERP_SCALE, maxAge: 2, startColor: [1, 0, 0, 1], endColor: [0, 0, 1, 0], startScale: [0.5, 0.5], endScale: [1, 2] };

test("reads the legacy 86-byte particle block", () => {
  const bytes = packSystem(SYS, PART);
  assert.equal(bytes.length, PS_LEGACY_SIZE);
  const ps = parseParticleSystem(bytes);
  assert.equal(ps.crc, 1234);
  assert.equal(ps.pattern, PSRC_PATTERN.EXPLODE);
  close(ps.burstRate, 0.5);
  close(ps.burstRadius, 1);
  close(ps.burstSpeedMax, 2);
  assert.equal(ps.burstPartCount, 5);
  close(ps.accel[2], -1);
  close(ps.accel[0], 0);
  assert.equal(ps.imageId, "11111111-1111-1111-1111-111111111111");
  close(ps.part.maxAge, 2);
  assert.deepEqual(ps.part.startColor, [1, 0, 0, 1]);
  assert.deepEqual(ps.part.endScale, [1, 2]);
  assert.equal(ps.part.blendSrc, PART_BLEND.SOURCE_ALPHA);
  assert.equal(ps.part.blendDst, PART_BLEND.ONE_MINUS_SOURCE_ALPHA);
});

test("reads the newer sized block with glow and blend functions", () => {
  const part = { ...PART, flags: PART.flags | PART_FLAG.DATA_GLOW | PART_FLAG.DATA_BLEND, glow: [0.2, 0.8], blend: [PART_BLEND.ONE, PART_BLEND.ONE] };
  const ps = parseParticleSystem(packSystem(SYS, part, { sized: true }));
  assert.equal(ps.crc, 1234);
  close(ps.part.startGlow, 0.2, 0.01);
  close(ps.part.endGlow, 0.8, 0.01);
  assert.equal(ps.part.blendSrc, PART_BLEND.ONE);
  assert.equal(ps.part.blendDst, PART_BLEND.ONE);
});

test("an empty or zero-CRC block means no particles", () => {
  assert.equal(parseParticleSystem(new Uint8Array(0)), null);
  assert.equal(parseParticleSystem(null), null);
  assert.equal(parseParticleSystem(packSystem({ ...SYS, crc: 0 }, PART)), null);
});

test("projector and reflection probe extra params", () => {
  const img = new Uint8Array(28);
  img.fill(0x22, 0, 16);
  const dv = new DataView(img.buffer);
  dv.setFloat32(16, 1.2, true);
  dv.setFloat32(20, -3, true);
  dv.setFloat32(24, 0.5, true);
  const probe = new Uint8Array(9);
  new DataView(probe.buffer).setFloat32(0, 0.75, true);
  new DataView(probe.buffer).setFloat32(4, 2, true);
  probe[8] = 0x05; // box + mirror
  const parts = [[EP_LIGHT_IMAGE, img], [EP_REFLECTION_PROBE, probe]];
  const bytes = [parts.length];
  for (const [type, data] of parts) bytes.push(type & 0xff, type >> 8, data.length, 0, 0, 0, ...data);
  const x = parseExtraParams(new Uint8Array(bytes));
  assert.equal(x.lightImage.textureId, "22222222-2222-2222-2222-222222222222");
  close(x.lightImage.fov, 1.2);
  close(x.lightImage.focus, -3);
  assert.equal(x.reflectionProbe.mirror, true);
  assert.equal(x.reflectionProbe.box, true);
  assert.equal(x.reflectionProbe.dynamic, false);
  close(x.reflectionProbe.ambiance, 0.75);
});

const seq = (vals) => {
  let i = 0;
  return () => vals[i++ % vals.length];
};

test("bursts of PSYS_SRC_BURST_PART_COUNT every burst rate, dying at their max age", () => {
  const budget = new ParticleBudget(1000);
  const s = new ParticleSource(parseParticleSystem(packSystem(SYS, PART)), budget);
  const src = { pos: [10, 10, 20], rot: [0, 0, 0, 1] };
  s.update(0.01, src);
  assert.equal(s.particles.length, 5);
  for (let i = 0; i < 25; i++) s.update(0.02, src); // to t = 0.51
  assert.equal(s.particles.length, 10);
  for (let i = 0; i < 200; i++) s.update(0.02, src);
  // two seconds of life, a burst of five every half second
  assert.ok(s.particles.length >= 15 && s.particles.length <= 25, String(s.particles.length));
  assert.equal(budget.count, s.particles.length);
  // explode: each starts on the burst radius and moves outward, falling with the acceleration
  const p = s.spawn(src);
  close(Math.hypot(p.off[0], p.off[1], p.off[2]), 1);
  const speed = Math.hypot(...p.vel);
  assert.ok(speed >= 1 && speed <= 2);
  s.clear();
  assert.equal(budget.count, 0);
});

test("the max particle count caps every emitter together", () => {
  const budget = new ParticleBudget(12);
  const a = new ParticleSource(parseParticleSystem(packSystem(SYS, PART)), budget);
  const b = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, crc: 99 }, PART)), budget);
  const src = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  for (let i = 0; i < 100; i++) {
    a.update(0.05, src);
    b.update(0.05, src);
    assert.ok(budget.count <= 12);
  }
  assert.equal(budget.count, a.particles.length + b.particles.length);
  assert.ok(budget.count > 6);
});

test("colour and scale move from start to end over a particle's life", () => {
  const s = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, pattern: PSRC_PATTERN.DROP }, PART)), new ParticleBudget(100));
  const src = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  s.update(0.001, src);
  for (let i = 0; i < 10; i++) s.update(0.0999, src); // ~1 s: half its life
  const first = s.particles[0];
  close(first.color[0], 0.5, 0.02);
  close(first.color[2], 0.5, 0.02);
  close(first.color[3], 0.5, 0.02);
  close(first.scale[1], 1.25, 0.02);
});

test("linear targeting travels straight from the emitter to the target", () => {
  const part = { ...PART, flags: PART_FLAG.TARGET_POS | PART_FLAG.TARGET_LINEAR };
  const s = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, count: 1, burstRate: 10 }, part)), new ParticleBudget(100));
  const src = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  s.update(0.0001, src, [10, 0, 0]);
  for (let i = 0; i < 10; i++) s.update(0.1, src, [10, 0, 0]);
  const p = s.particles[0];
  close(p.pos[0], 5, 0.01);
  close(p.pos[1], 0);
});

test("bouncing particles stay above the emitter; following ones move with it", () => {
  const part = { ...PART, flags: PART_FLAG.BOUNCE };
  const s = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, accel: [0, 0, -9] }, part)), new ParticleBudget(100));
  const src = { pos: [0, 0, 5], rot: [0, 0, 0, 1] };
  for (let i = 0; i < 60; i++) {
    s.update(0.03, src);
    for (const p of s.particles) assert.ok(p.pos[2] >= 5 - 1e-9);
  }
  const f = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, pattern: PSRC_PATTERN.DROP, accel: [0, 0, 0] }, { ...PART, flags: PART_FLAG.FOLLOW_SRC })), new ParticleBudget(100));
  f.update(0.01, { pos: [0, 0, 0], rot: [0, 0, 0, 1] });
  f.update(0.01, { pos: [3, 4, 0], rot: [0, 0, 0, 1] });
  assert.deepEqual(f.particles[0].pos.map((v) => Math.round(v * 1000) / 1000), [3, 4, 0]);
});

test("cones point along the emitter's +Z, turned by its rotation", () => {
  const sys = { ...SYS, pattern: PSRC_PATTERN.ANGLE_CONE, innerAngle: 0, outerAngle: 0.1, speedMin: 1, speedMax: 1 };
  const s = new ParticleSource(parseParticleSystem(packSystem(sys, PART)), new ParticleBudget(100), { random: seq([0.3, 0.7, 0.1, 0.9, 0.5]) });
  const up = s.spawn({ pos: [0, 0, 0], rot: [0, 0, 0, 1] });
  assert.ok(up.vel[2] > 0.99);
  // a prim turned 90° around X: its +Z points to -Y
  const q = [Math.sin(Math.PI / 4), 0, 0, Math.cos(Math.PI / 4)];
  const side = s.spawn({ pos: [0, 0, 0], rot: q });
  assert.ok(side.vel[1] < -0.99, JSON.stringify(side.vel));
  const r = rotate([0, 0, 1], q);
  close(r[1], -1);
});

test("a system stops emitting after PSYS_SRC_MAX_AGE; the live particles play out", () => {
  const s = new ParticleSource(parseParticleSystem(packSystem({ ...SYS, maxAge: 1 }, PART)), new ParticleBudget(100));
  const src = { pos: [0, 0, 0], rot: [0, 0, 0, 1] };
  for (let i = 0; i < 60; i++) s.update(0.02, src); // 1.2 s
  const n = s.particles.length;
  assert.ok(n > 0 && s.expired);
  for (let i = 0; i < 20; i++) s.update(0.02, src);
  assert.ok(s.particles.length <= n);
  for (let i = 0; i < 150; i++) s.update(0.02, src);
  assert.equal(s.particles.length, 0);
  assert.equal(s.alive, false);
});
