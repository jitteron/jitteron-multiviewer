// Writes .anim keyframe files (version 1.0) for tests and the mock grid.
export function encodeAnim({ priority = 1, duration = 1, loop = true, handPose = 0, joints = [] }) {
  const out = [];
  const u8 = (v) => out.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const s32 = (v) => { u16(v & 0xffff); u16((v >>> 16) & 0xffff); };
  const f32 = (v) => out.push(...new Uint8Array(new Float32Array([v]).buffer));
  const str = (s) => { for (const c of s) u8(c.charCodeAt(0)); u8(0); };
  const q = (v, lo, hi) => Math.round(((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 65535);
  u16(1); u16(0); s32(priority); f32(duration); str(""); f32(0); f32(duration); s32(loop ? 1 : 0); f32(0.2); f32(0.2); s32(handPose);
  s32(joints.length);
  for (const j of joints) {
    str(j.name); s32(j.priority ?? priority);
    s32(j.rot?.length || 0);
    for (const k of j.rot || []) { u16(q(k.t, 0, duration)); let [x, y, z, w] = k.q; if (w < 0) { x = -x; y = -y; z = -z; } u16(q(x, -1, 1)); u16(q(y, -1, 1)); u16(q(z, -1, 1)); }
    s32(j.pos?.length || 0);
    for (const k of j.pos || []) { u16(q(k.t, 0, duration)); u16(q(k.v[0], -5, 5)); u16(q(k.v[1], -5, 5)); u16(q(k.v[2], -5, 5)); }
  }
  s32(0); // constraints
  return Uint8Array.from(out);
}
