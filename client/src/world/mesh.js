// Mesh asset decoding. A mesh asset is a binary-LLSD header map followed by
// zlib-compressed binary-LLSD blocks (one per LOD, plus skin / physics). Each
// LOD block is an array of sub-meshes (one per texture face) with quantized
// positions, normals, UVs and a triangle list.
import { unzlibSync } from "fflate";
import { fromBinary } from "../net/llsd.js";

export const LODS = ["high_lod", "medium_lod", "low_lod", "lowest_lod"];

export function parseMeshHeader(bytes) {
  const { value, end } = fromBinary(bytes, 0);
  return { header: value || {}, headerSize: end };
}

function block(bytes, headerSize, info) {
  if (!info || typeof info.offset !== "number" || !info.size) return null;
  const start = headerSize + info.offset;
  const data = bytes.subarray(start, start + info.size);
  if (data.length < info.size) throw new Error(`mesh block truncated (${data.length}/${info.size} bytes)`);
  return inflateBlock(data);
}

/** One compressed block (a LOD or the skin) on its own, as fetched by byte range. */
function inflateBlock(data) {
  return fromBinary(unzlibSync(data), 0).value;
}

function u16s(bin) {
  if (!bin) return new Uint16Array(0);
  const n = bin.length >> 1;
  const out = new Uint16Array(n);
  for (let i = 0; i < n; i++) out[i] = bin[i * 2] | (bin[i * 2 + 1] << 8);
  return out;
}

function domain(d, def) {
  const mn = d?.Min ?? def[0];
  const mx = d?.Max ?? def[1];
  return [mn, mx];
}

/** Decode one LOD into faces: [{ positions, normals, uvs, indices } | null] */
export function decodeLod(bytes, headerSize, info) {
  return facesOf(block(bytes, headerSize, info));
}

/** Decode a LOD block fetched on its own (byte range). */
export function decodeLodBlock(data) {
  return facesOf(inflateBlock(data));
}

export function decodeSkinBlock(data) {
  return skinOf(inflateBlock(data));
}

function facesOf(subs) {
  if (!Array.isArray(subs)) return null;
  return subs.map((sm) => {
    if (!sm || sm.NoGeometry) return null;
    const qp = u16s(sm.Position);
    const [pmin, pmax] = domain(sm.PositionDomain, [[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]]);
    const nv = qp.length / 3;
    if (!nv) return null;
    const positions = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      for (let k = 0; k < 3; k++) positions[i * 3 + k] = (qp[i * 3 + k] / 65535) * (pmax[k] - pmin[k]) + pmin[k];
    }
    let normals = null;
    if (sm.Normal) {
      const qn = u16s(sm.Normal);
      if (qn.length === nv * 3) {
        normals = new Float32Array(nv * 3);
        for (let i = 0; i < qn.length; i++) normals[i] = (qn[i] / 65535) * 2 - 1;
      }
    }
    let uvs = null;
    if (sm.TexCoord0) {
      const qt = u16s(sm.TexCoord0);
      const [tmin, tmax] = domain(sm.TexCoord0Domain, [[0, 0], [1, 1]]);
      if (qt.length === nv * 2) {
        uvs = new Float32Array(nv * 2);
        for (let i = 0; i < nv; i++) {
          uvs[i * 2] = (qt[i * 2] / 65535) * (tmax[0] - tmin[0]) + tmin[0];
          uvs[i * 2 + 1] = (qt[i * 2 + 1] / 65535) * (tmax[1] - tmin[1]) + tmin[1];
        }
      }
    }
    let skinIndex = null, skinWeight = null;
    if (sm.Weights instanceof Uint8Array) ({ skinIndex, skinWeight } = decodeWeights(sm.Weights, nv));
    const tri = u16s(sm.TriangleList);
    const indices = new Uint32Array(tri.length);
    for (let i = 0; i < tri.length; i++) indices[i] = tri[i] < nv ? tri[i] : 0;
    return { positions, normals, uvs: uvs || new Float32Array(nv * 2), indices, skinIndex, skinWeight };
  });
}

/**
 * Per-vertex skin weights: up to four (joint index u8, weight u16) pairs,
 * terminated early by 0xFF. Returns 4-wide index/weight arrays, normalized.
 */
export function decodeWeights(bin, nv) {
  const skinIndex = new Uint16Array(nv * 4);
  const skinWeight = new Float32Array(nv * 4);
  let p = 0;
  for (let v = 0; v < nv && p < bin.length; v++) {
    let n = 0, sum = 0;
    let joint = bin[p++];
    while (joint !== 0xff && p + 1 < bin.length + 1) {
      const w = Math.min(0.999, Math.max(0.001, (bin[p] | (bin[p + 1] << 8)) / 65535));
      p += 2;
      skinIndex[v * 4 + n] = joint;
      skinWeight[v * 4 + n] = w;
      sum += w;
      if (++n >= 4) break;
      joint = bin[p++];
    }
    if (sum > 0) for (let k = 0; k < 4; k++) skinWeight[v * 4 + k] /= sum;
    else skinWeight[v * 4] = 1;
  }
  return { skinIndex, skinWeight };
}

/** Column-major 4x4 from the LLSD array (the viewer stores row vectors). */
function mat4(arr) {
  if (!Array.isArray(arr) || arr.length < 16) return null;
  return arr.map(Number);
}

export function decodeSkin(bytes, headerSize, info) {
  return skinOf(block(bytes, headerSize, info));
}

function skinOf(s) {
  if (!s) return null;
  return {
    bindShape: mat4(s.bind_shape_matrix),
    jointNames: s.joint_names || [],
    inverseBind: (s.inverse_bind_matrix || []).map(mat4),
    pelvisOffset: s.pelvis_offset || 0,
    altInverseBind: (s.alt_inverse_bind_matrix || []).map(mat4),
    lockScale: !!s.lock_scale_if_joint_position,
  };
}

/** Full decode for the render thread: header + best available LOD + skin. */
export function decodeMesh(bytes, preferLod = 0) {
  const { header, headerSize } = parseMeshHeader(bytes);
  let faces = null;
  let lodUsed = null;
  for (let k = preferLod; k < LODS.length && !faces; k++) {
    try {
      faces = decodeLod(bytes, headerSize, header[LODS[k]]);
      lodUsed = LODS[k];
    } catch {
      faces = null;
    }
  }
  if (!faces) {
    for (let k = preferLod - 1; k >= 0 && !faces; k--) {
      try {
        faces = decodeLod(bytes, headerSize, header[LODS[k]]);
        lodUsed = LODS[k];
      } catch {}
    }
  }
  let skin = null;
  if (header.skin) {
    try {
      skin = decodeSkin(bytes, headerSize, header.skin);
    } catch {}
  }
  return { faces: faces || [], lod: lodUsed, skin };
}
