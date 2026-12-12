// Builds mesh assets (binary-LLSD header + zlib-compressed LLSD blocks) for
// tests and the mock grid.
import zlib from "node:zlib";

class Writer {
  constructor() {
    this.parts = [];
  }
  byte(c) {
    this.parts.push(Buffer.from([typeof c === "string" ? c.charCodeAt(0) : c]));
  }
  u32(v) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v);
    this.parts.push(b);
  }
  value(v) {
    if (v === null || v === undefined) return this.byte("!");
    if (v === true || v === false) return this.byte(v ? "1" : "0");
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      this.byte("b");
      this.u32(v.length);
      this.parts.push(Buffer.from(v));
      return;
    }
    if (Array.isArray(v)) {
      this.byte("[");
      this.u32(v.length);
      for (const x of v) this.value(x);
      this.byte("]");
      return;
    }
    if (typeof v === "number") {
      if (Number.isInteger(v) && !Object.is(v, -0) && v.__real === undefined) {
        this.byte("i");
        const b = Buffer.alloc(4);
        b.writeInt32BE(v);
        this.parts.push(b);
      } else {
        this.byte("r");
        const b = Buffer.alloc(8);
        b.writeDoubleBE(v);
        this.parts.push(b);
      }
      return;
    }
    if (typeof v === "object" && v.real !== undefined) {
      this.byte("r");
      const b = Buffer.alloc(8);
      b.writeDoubleBE(v.real);
      this.parts.push(b);
      return;
    }
    if (typeof v === "string") {
      this.byte("s");
      const s = Buffer.from(v);
      this.u32(s.length);
      this.parts.push(s);
      return;
    }
    this.byte("{");
    const keys = Object.keys(v);
    this.u32(keys.length);
    for (const k of keys) {
      this.byte("k");
      const s = Buffer.from(k);
      this.u32(s.length);
      this.parts.push(s);
      this.value(v[k]);
    }
    this.byte("}");
  }
  done() {
    return Buffer.concat(this.parts);
  }
}

export function binaryLLSD(v) {
  const w = new Writer();
  w.value(v);
  return w.done();
}

const real = (x) => ({ real: x });
const u16buf = (arr) => {
  const b = Buffer.alloc(arr.length * 2);
  arr.forEach((v, i) => b.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(v))), i * 2));
  return b;
};

/**
 * faces: [{ positions: [[x,y,z]...], triangles: [[a,b,c]...], uvs?, weights?: [[[joint, w]...]...] }]
 * skin (optional): { jointNames, inverseBind: [16-array...], bindShape: 16-array, altInverseBind?, pelvisOffset?, lockScale? }
 */
export function encodeMesh(faces, skin) {
  const submeshes = faces.map((f) => {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const p of f.positions) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], p[k]); mx[k] = Math.max(mx[k], p[k]); }
    const q = [];
    for (const p of f.positions) for (let k = 0; k < 3; k++) q.push(((p[k] - mn[k]) / (mx[k] - mn[k] || 1)) * 65535);
    const uv = [];
    for (const t of f.uvs || f.positions.map(() => [0.5, 0.5])) uv.push(t[0] * 65535, t[1] * 65535);
    const sm = {
      Position: u16buf(q),
      PositionDomain: { Min: mn.map(real), Max: mx.map(real) },
      TriangleList: u16buf(f.triangles.flat()),
      TexCoord0: u16buf(uv),
      TexCoord0Domain: { Min: [real(0), real(0)], Max: [real(1), real(1)] },
    };
    if (f.weights) {
      const bytes = [];
      for (const list of f.weights) {
        list.slice(0, 4).forEach(([j, w]) => bytes.push(j, Math.round(w * 65535) & 255, Math.round(w * 65535) >> 8));
        if (list.length < 4) bytes.push(0xff);
      }
      sm.Weights = Buffer.from(bytes);
    }
    return sm;
  });
  const lod = zlib.deflateSync(binaryLLSD(submeshes));
  const blocks = [lod];
  const header = { high_lod: { offset: 0, size: lod.length } };
  if (skin) {
    const s = {
      joint_names: skin.jointNames,
      inverse_bind_matrix: skin.inverseBind.map((m) => m.map(real)),
      bind_shape_matrix: skin.bindShape.map(real),
    };
    if (skin.altInverseBind) s.alt_inverse_bind_matrix = skin.altInverseBind.map((m) => m.map(real));
    if (skin.pelvisOffset) s.pelvis_offset = real(skin.pelvisOffset);
    if (skin.lockScale) s.lock_scale_if_joint_position = true;
    const sb = zlib.deflateSync(binaryLLSD(s));
    header.skin = { offset: lod.length, size: sb.length };
    blocks.push(sb);
  }
  return Buffer.concat([binaryLLSD(header), ...blocks]);
}

/** 4x4 translation in the viewer's row-major layout (translation in elements 12..14). */
export function translation(x, y, z) {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}
