// Terrain (LayerData) decoding.
//
// Land layers arrive as bit-packed groups of 16x16 patches. Each patch holds
// quantized DCT coefficients in zig-zag order; the viewer de-quantizes them,
// runs an inverse 2D DCT and scales the result into metres.

const END_OF_PATCHES = 97;

export const LAYER_LAND = 0x4c; // 'L'
export const LAYER_LAND_LARGE = 0x4d; // 'M' (variable-size regions, OpenSim)
export const LAYER_WATER = 0x57; // 'W'
export const LAYER_WIND = 0x37; // '7'
export const LAYER_CLOUD = 0x38; // '8'

/**
 * Bit reader matching the simulator's packer: bits are taken MSB first. Values
 * wider than 8 bits are assembled one byte at a time with the first byte read
 * being the least significant (the packer copies little-endian memory).
 */
class BitReader {
  constructor(bytes) {
    this.b = bytes;
    this.byte = 0;
    this.bit = 0; // bits consumed in current byte
  }
  bits(n) {
    let out = 0;
    let shift = 0;
    while (n > 0) {
      const chunk = n > 8 ? 8 : n;
      n -= chunk;
      let v = 0;
      for (let k = 0; k < chunk; k++) {
        const cur = this.b[this.byte] ?? 0;
        v = (v << 1) | ((cur >> (7 - this.bit)) & 1);
        if (++this.bit === 8) {
          this.bit = 0;
          this.byte++;
        }
      }
      out += v * 2 ** shift;
      shift += 8;
    }
    return out;
  }
  float() {
    const u = this.bits(32);
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, u >>> 0, true);
    return dv.getFloat32(0, true);
  }
  get eof() {
    return this.byte >= this.b.length;
  }
}

const tables = new Map();

function getTables(size) {
  let t = tables.get(size);
  if (t) return t;
  // zig-zag: position (row-major) -> coefficient index in the stream
  const zig = new Int32Array(size * size);
  let x = 0, y = 0, diag = false, right = true;
  for (let count = 0; x < size && y < size; count++) {
    zig[y * size + x] = count;
    if (!diag) {
      if (right) {
        if (x < size - 1) x++;
        else y++;
        right = false;
      } else {
        if (y < size - 1) y++;
        else x++;
        right = true;
      }
      diag = true;
    } else if (right) {
      x++;
      y--;
      if (x === size - 1 || y === 0) diag = false;
    } else {
      x--;
      y++;
      if (x === 0 || y === size - 1) diag = false;
    }
  }
  const dq = new Float32Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) dq[j * size + i] = 1 + 2 * (i + j);
  // cosines[u*size + n] = cos((2n+1) u pi / (2 size))
  const cos = new Float32Array(size * size);
  for (let u = 0; u < size; u++) for (let n = 0; n < size; n++) cos[u * size + n] = Math.cos(((2 * n + 1) * u * Math.PI) / (2 * size));
  t = { zig, dq, cos };
  tables.set(size, t);
  return t;
}

function idct2d(block, size, cos) {
  const tmp = new Float32Array(size * size);
  const R = Math.SQRT1_2;
  // columns
  for (let c = 0; c < size; c++) {
    for (let n = 0; n < size; n++) {
      let total = R * block[c];
      for (let u = 1; u < size; u++) total += block[u * size + c] * cos[u * size + n];
      tmp[n * size + c] = total;
    }
  }
  // rows
  const out = new Float32Array(size * size);
  const scale = 2 / size;
  for (let r = 0; r < size; r++) {
    const row = r * size;
    for (let n = 0; n < size; n++) {
      let total = R * tmp[row];
      for (let u = 1; u < size; u++) total += tmp[row + u] * cos[u * size + n];
      out[row + n] = total * scale;
    }
  }
  return out;
}

/**
 * Decode one LayerData payload.
 * Returns { type, patchSize, patches: [{ px, py, heights: Float32Array(size*size) }] }
 */
export function decodeLayer(data, layerType) {
  const br = new BitReader(data);
  const stride = br.bits(16);
  const patchSize = br.bits(8);
  const type = br.bits(8);
  const large = layerType === LAYER_LAND_LARGE || type === LAYER_LAND_LARGE || layerType === 0x58 || layerType === 0x39 || layerType === 0x3a;
  const size = patchSize || 16;
  const { zig, dq, cos } = getTables(size);
  const patches = [];
  const coeffs = new Int32Array(size * size);
  while (!br.eof) {
    const qw = br.bits(8);
    if (qw === END_OF_PATCHES) break;
    const dcOffset = br.float();
    const range = br.bits(16);
    const ids = br.bits(large ? 32 : 10);
    const px = large ? Math.floor(ids / 65536) : ids >> 5;
    const py = large ? ids & 0xffff : ids & 0x1f;
    const wbits = (qw & 0x0f) + 2;

    coeffs.fill(0);
    for (let i = 0; i < size * size; i++) {
      if (!br.bits(1)) continue; // zero
      if (!br.bits(1)) break; // end of block
      const neg = br.bits(1);
      const v = br.bits(wbits);
      coeffs[i] = neg ? -v : v;
    }
    const block = new Float32Array(size * size);
    for (let k = 0; k < size * size; k++) block[k] = coeffs[zig[k]] * dq[k];
    const spatial = idct2d(block, size, cos);

    const prequant = (qw >> 4) + 2;
    const quantize = 1 << prequant;
    const mult = range / quantize;
    const addval = mult * (1 << (prequant - 1)) + dcOffset;
    const heights = new Float32Array(size * size);
    for (let k = 0; k < size * size; k++) heights[k] = spatial[k] * mult + addval;
    patches.push({ px, py, heights });
  }
  return { stride, patchSize: size, type, patches };
}

/** Height field for a region. Grid of (size+1)^2 samples so edges can be stitched. */
export class Heightmap {
  constructor(size = 256) {
    this.size = size;
    this.h = new Float32Array(size * size).fill(20);
    this.received = new Uint8Array((size / 16) * (size / 16));
    this.version = 0;
  }
  applyPatches(layer) {
    const ps = layer.patchSize;
    const perEdge = this.size / ps;
    for (const p of layer.patches) {
      if (p.px >= perEdge || p.py >= perEdge) continue;
      for (let j = 0; j < ps; j++) {
        const row = (p.py * ps + j) * this.size + p.px * ps;
        for (let i = 0; i < ps; i++) this.h[row + i] = p.heights[j * ps + i];
      }
      this.received[p.py * perEdge + p.px] = 1;
    }
    this.version++;
  }
  /** Whether the patch holding sample (x, y) has arrived (integer metres inside the region). */
  has(x, y) {
    const s = this.size;
    if (x < 0 || y < 0 || x >= s || y >= s) return false;
    return this.received[(y >> 4) * (s >> 4) + (x >> 4)] === 1;
  }
  at(x, y) {
    const s = this.size;
    const xi = Math.max(0, Math.min(s - 1, x | 0));
    const yi = Math.max(0, Math.min(s - 1, y | 0));
    return this.h[yi * s + xi];
  }
  /** Bilinear sample in metres. */
  sample(x, y) {
    const s = this.size;
    const fx = Math.max(0, Math.min(s - 1.001, x));
    const fy = Math.max(0, Math.min(s - 1.001, y));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const x1 = Math.min(s - 1, x0 + 1), y1 = Math.min(s - 1, y0 + 1);
    const h00 = this.h[y0 * s + x0], h10 = this.h[y0 * s + x1], h01 = this.h[y1 * s + x0], h11 = this.h[y1 * s + x1];
    return (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
  }
}
