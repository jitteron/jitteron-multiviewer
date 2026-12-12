// Off-main-thread decoding: JPEG2000 textures (OpenJPEG WASM) and mesh assets.
import { decode as decodeJ2k } from "@abasb75/jpeg2000-decoder";
import { JpxImage } from "jpeg2000";
import { decodeMesh, decodeLodBlock, decodeSkinBlock } from "../world/mesh.js";
import { parseAnim } from "../avatar/formats.js";

// The decoder library logs its module object once; keep the console clean.
const origLog = console.log;
console.log = () => {};

function pickLevel(width, height, maxSize, levels) {
  let lvl = 0;
  let w = width, h = height;
  while ((w > maxSize || h > maxSize) && lvl < levels) {
    w = Math.ceil(w / 2);
    h = Math.ceil(h / 2);
    lvl++;
  }
  return lvl;
}

function readSiz(bytes) {
  // J2K codestream: SOC (FF4F) then SIZ (FF51). Second Life sends bare
  // codestreams; also accept a JP2 container by searching for the markers.
  let s = -1;
  for (let i = 0; i < Math.min(bytes.length - 4, 2048); i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0x4f && bytes[i + 2] === 0xff && bytes[i + 3] === 0x51) {
      s = i;
      break;
    }
  }
  if (s < 0 || s + 42 > bytes.length) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + s, bytes.byteLength - s);
  const w = dv.getUint32(8) - dv.getUint32(16);
  const h = dv.getUint32(12) - dv.getUint32(20);
  const comps = dv.getUint16(40);
  // COD marker for number of decomposition levels
  let levels = 5;
  for (let p = s + 4; p < Math.min(bytes.length - 12, s + 512); p++) {
    if (bytes[p] === 0xff && bytes[p + 1] === 0x52) {
      levels = bytes[p + 4 + 5];
      break;
    }
  }
  return { w, h, comps, levels };
}

// The pure-JS decoder reads big-endian integers through Node's Buffer API.
class ByteView extends Uint8Array {
  readInt8(o) { return (this[o] << 24) >> 24; }
  readUInt16BE(o) { return (this[o] << 8) | this[o + 1]; }
  readUInt32BE(o) { return ((this[o] << 24) | (this[o + 1] << 16) | (this[o + 2] << 8) | this[o + 3]) >>> 0; }
  subarray(a, b) { return new ByteView(this.buffer, this.byteOffset + (a ?? 0), Math.max(0, (b ?? this.length) - (a ?? 0))); }
}

/** Box-filter downscale of interleaved pixels by 2^level. */
function downscale(src, w, h, comps, level) {
  if (!level) return { data: src, width: w, height: h };
  const f = 1 << level;
  const W = Math.max(1, Math.floor(w / f)), H = Math.max(1, Math.floor(h / f));
  const out = new Uint8Array(W * H * comps);
  const n = f * f;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      for (let c = 0; c < comps; c++) {
        let acc = 0;
        for (let j = 0; j < f; j++) {
          const row = ((y * f + j) * w + x * f) * comps + c;
          for (let i = 0; i < f; i++) acc += src[row + i * comps];
        }
        out[(y * W + x) * comps + c] = acc / n;
      }
    }
  }
  return { data: out, width: W, height: H };
}

/**
 * Decide how a texture with an alpha channel is drawn. Alpha values are put
 * into 16 buckets; a texture is a "mask" (alpha test) when almost none of
 * them are mid-range, "blend" otherwise. Fully opaque counts as "none";
 * all-low or all-high but not uniform alpha counts as "blend".
 */
function classifyAlpha(rgba) {
  const buckets = new Uint32Array(16);
  let total = 0, count = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i];
    buckets[a >> 4]++;
    total += a;
    count++;
  }
  if (!count || total === 255 * count) return "none";
  let mid = 0, low = 0, high = 0;
  for (let b = 0; b < 16; b++) {
    if (b >= 2 && b <= 12) mid += buckets[b];
    if (b < 8) low += buckets[b];
    else high += buckets[b];
  }
  const notMask = mid > count / 48 || (low === count && total !== 0) || (high === count && total !== 255 * count);
  return notMask ? "blend" : "mask";
}

async function decodeTexture(bytes, maxSize, keepPixels) {
  const siz = readSiz(bytes);
  const level = siz ? pickLevel(siz.w, siz.h, maxSize, siz.levels) : 0;
  let width, height, componentCount, src;
  if (siz && (siz.comps >= 4 || siz.comps === 2)) {
    // The WASM build drops the alpha channel (and returns only RGB for the 5-component
    // server-side bakes), so images with alpha use the JS decoder.
    const img = new JpxImage();
    const view = new ByteView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    img.parse(view);
    const tile = img.tiles[0];
    componentCount = img.componentsCount;
    const d = downscale(tile.items, img.width, img.height, componentCount, level);
    width = d.width;
    height = d.height;
    src = d.data;
  } else {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const r = await decodeJ2k(ab, { decodeLevel: level });
    ({ width, height, componentCount } = r.frameInfo);
    src = new Uint8Array(r.decodedBuffer);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  let translucent = 0, cutout = 0;
  if (componentCount === 4) {
    rgba.set(src.subarray(0, n * 4));
  } else if (componentCount > 4) {
    // Avatar bakes carry 5 components (red, green, blue, alpha/height, morph mask);
    // like the desktop viewer, keep the first four.
    let maxA = 0;
    for (let i = 0, j = 0; i < n; i++, j += componentCount) {
      rgba[i * 4] = src[j];
      rgba[i * 4 + 1] = src[j + 1];
      rgba[i * 4 + 2] = src[j + 2];
      const a = src[j + 3];
      rgba[i * 4 + 3] = a;
      if (a > maxA) maxA = a;
    }
    // Server-side bakes without alpha layers leave the 4th channel all zero: that means opaque, not invisible.
    if (maxA === 0) for (let i = 3; i < n * 4; i += 4) rgba[i] = 255;
  }
  if (componentCount >= 4) {
    for (let i = 3; i < n * 4; i += 4) {
      const a = rgba[i];
      if (a < 250) {
        if (a > 5) translucent++;
        else cutout++;
      }
    }
  } else if (componentCount === 3) {
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      rgba[i * 4] = src[j];
      rgba[i * 4 + 1] = src[j + 1];
      rgba[i * 4 + 2] = src[j + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (componentCount === 2) {
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = src[j];
      rgba[i * 4 + 3] = src[j + 1];
      if (src[j + 1] < 250) src[j + 1] > 5 ? translucent++ : cutout++;
    }
  } else {
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = src[i];
      rgba[i * 4 + 3] = 255;
    }
  }
  // Store bottom-up like the viewer does (image top ends up at v = 1)
  const row = width * 4;
  const tmp = new Uint8Array(row);
  for (let y = 0; y < height >> 1; y++) {
    const a = y * row, b = (height - 1 - y) * row;
    tmp.set(rgba.subarray(a, a + row));
    rgba.copyWithin(a, b, b + row);
    rgba.set(tmp, b);
  }
  // alpha mode: none / mask / blend (same idea as the desktop viewer's alpha analysis)
  const hasAlpha = componentCount >= 4 || componentCount === 2;
  const alpha = hasAlpha ? classifyAlpha(rgba) : "none";
  void translucent;
  void cutout;
  return { width, height, rgba, alpha, fullWidth: siz?.w ?? width, fullHeight: siz?.h ?? height, keepPixels };
}

self.onmessage = async (ev) => {
  const { id, kind, bytes, maxSize = 1024, lod = 0 } = ev.data;
  try {
    if (kind === "texture") {
      const out = await decodeTexture(bytes, maxSize);
      self.postMessage({ id, ok: true, result: out }, [out.rgba.buffer]);
    } else if (kind === "mesh") {
      const out = decodeMesh(bytes, lod);
      const transfer = [];
      for (const f of out.faces) if (f) transfer.push(f.positions.buffer, f.uvs.buffer, f.indices.buffer, ...(f.normals ? [f.normals.buffer] : []), ...(f.skinIndex ? [f.skinIndex.buffer, f.skinWeight.buffer] : []));
      self.postMessage({ id, ok: true, result: out }, transfer);
    } else if (kind === "mesh-parts") {
      // a LOD block and (optionally) the skin block, fetched by byte range
      const faces = decodeLodBlock(ev.data.lodBytes) || [];
      const skin = ev.data.skinBytes ? decodeSkinBlock(ev.data.skinBytes) : null;
      const out = { faces, skin, lod: ev.data.lodName };
      const transfer = [];
      for (const f of faces) if (f) transfer.push(f.positions.buffer, f.uvs.buffer, f.indices.buffer, ...(f.normals ? [f.normals.buffer] : []), ...(f.skinIndex ? [f.skinIndex.buffer, f.skinWeight.buffer] : []));
      self.postMessage({ id, ok: true, result: out }, transfer);
    } else if (kind === "anim") {
      self.postMessage({ id, ok: true, result: parseAnim(bytes) });
    } else throw new Error(`unknown job ${kind}`);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};
void origLog;
