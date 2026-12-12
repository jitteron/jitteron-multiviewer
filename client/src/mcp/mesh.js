// Mesh uploads through the MCP interface: a glTF 2.0 model (.glb, or .gltf with
// its buffers embedded as data: URIs) made into a Second Life mesh asset.
//
// The asset is what the desktop viewer's uploader writes (LLModel::writeModel):
// a binary-LLSD header map of { offset, size } per block, then the blocks, each
// zlib-compressed binary LLSD. A LOD block is an array of faces with positions,
// normals and UVs quantized to 16 bits over their domain, and a triangle list.
// world/mesh.js reads the same format.
//
// - One face per glTF material (at most 8, as in Second Life).
// - glTF is Y up; Second Life is Z up: the model is turned (options.zUp skips it).
// - The model is normalized into the unit cube round its centre; the instance's
//   scale gives it back its size in metres.
// - Lower LODs come from vertex clustering (options.lod "same": the full model).
// - Physics: one convex hull, the bounding box.
import { zlibSync } from "fflate";
import { toBinary } from "../net/llsd.js";

export const MAX_FACES = 8;
export const MAX_FACE_VERTICES = 65535;
export const MAX_SIDE = 64; // metres
export const MIN_SIDE = 0.01;

export class MeshError extends Error {}

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const UNSUPPORTED = ["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_mesh_quantization"];

// ---- reading glTF ------------------------------------------------------------------

function b64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The JSON and buffers of a .glb or a self-contained .gltf. */
export function readGltf(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let json, bin = null;
  if (u8.length >= 12 && dv.getUint32(0, true) === 0x46546c67) {
    if (dv.getUint32(4, true) !== 2) throw new MeshError("Only glTF 2.0 is read.");
    let p = 12;
    while (p + 8 <= u8.length) {
      const len = dv.getUint32(p, true), type = dv.getUint32(p + 4, true);
      const chunk = u8.subarray(p + 8, p + 8 + len);
      if (chunk.length < len) throw new MeshError("The .glb file is cut short.");
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === 0x004e4942 && !bin) bin = chunk;
      p += 8 + len + ((4 - (len % 4)) % 4);
    }
    if (!json) throw new MeshError("The .glb file has no JSON chunk.");
  } else {
    try {
      json = JSON.parse(new TextDecoder().decode(u8));
    } catch {
      throw new MeshError("This is not a glTF model: send a .glb file, or a .gltf with its buffers embedded (data: URIs).");
    }
  }
  if (!json?.asset || String(json.asset.version || "").split(".")[0] !== "2") throw new MeshError("Only glTF 2.0 is read.");
  const missing = (json.extensionsRequired || []).filter((e) => UNSUPPORTED.includes(e));
  if (missing.length) throw new MeshError(`The model is compressed with ${missing.join(", ")}: export it without compression.`);
  const buffers = (json.buffers || []).map((b, i) => {
    if (b.uri === undefined) {
      if (i !== 0 || !bin) throw new MeshError(`Buffer ${i} has no data.`);
      return bin;
    }
    const m = /^data:[^,]*;base64,(.*)$/s.exec(b.uri);
    if (!m) throw new MeshError(`The model refers to a separate file (${String(b.uri).slice(0, 80)}): send a .glb, or embed the buffers as data: URIs.`);
    return b64(m[1]);
  });
  return { json, buffers };
}

function accessor(g, i) {
  const acc = g.json.accessors?.[i];
  if (!acc) throw new MeshError(`Accessor ${i} is missing.`);
  if (acc.sparse) throw new MeshError("Sparse accessors are not read: export without them.");
  const n = COMPONENTS[acc.type], size = SIZE[acc.componentType];
  if (!n || !size) throw new MeshError(`Accessor ${i} has a type that is not read (${acc.type}, ${acc.componentType}).`);
  const out = new Float64Array(acc.count * n);
  if (acc.bufferView === undefined) return { data: out, n, count: acc.count };
  const bv = g.json.bufferViews?.[acc.bufferView];
  const buf = bv && g.buffers[bv.buffer ?? 0];
  if (!buf) throw new MeshError(`Buffer view ${acc.bufferView} is missing.`);
  const stride = bv.byteStride || n * size;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  if (acc.count && base + (acc.count - 1) * stride + n * size > buf.length) throw new MeshError(`Accessor ${i} reaches past the end of its buffer.`);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const t = acc.componentType, norm = !!acc.normalized;
  for (let e = 0; e < acc.count; e++) {
    for (let k = 0; k < n; k++) {
      const o = base + e * stride + k * size;
      let v;
      switch (t) {
        case 5126: v = dv.getFloat32(o, true); break;
        case 5125: v = dv.getUint32(o, true); break;
        case 5123: v = dv.getUint16(o, true); if (norm) v /= 65535; break;
        case 5122: v = dv.getInt16(o, true); if (norm) v = Math.max(v / 32767, -1); break;
        case 5121: v = dv.getUint8(o); if (norm) v /= 255; break;
        case 5120: v = dv.getInt8(o); if (norm) v = Math.max(v / 127, -1); break;
      }
      out[e * n + k] = v;
    }
  }
  return { data: out, n, count: acc.count };
}

// column-major 4x4 matrices, as glTF stores them
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
function nodeMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return node.matrix.map(Number);
  const [tx, ty, tz] = node.translation || [0, 0, 0];
  const [x, y, z, w] = node.rotation || [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale || [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
/** The normal matrix (inverse transpose of the upper 3x3), row-major 3x3, and the determinant's sign. */
function normalMatrix(m) {
  const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], i = m[10];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const k = det ? 1 / det : 0;
  // inverse transpose = cofactor matrix / det
  return {
    n: [(e * i - f * h) * k, -(d * i - f * g) * k, (d * h - e * g) * k, -(b * i - c * h) * k, (a * i - c * g) * k, -(a * h - b * g) * k, (b * f - c * e) * k, -(a * f - c * d) * k, (a * e - b * d) * k],
    flip: det < 0,
  };
}

function toSrgb(c) {
  c = Math.min(1, Math.max(0, Number(c) || 0));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}

function triangles(mode, idx, count) {
  const list = idx ? Array.from(idx) : Array.from({ length: count }, (_, i) => i);
  if (mode === 4) return list;
  const out = [];
  if (mode === 5) for (let i = 0; i + 2 < list.length; i++) i % 2 ? out.push(list[i + 1], list[i], list[i + 2]) : out.push(list[i], list[i + 1], list[i + 2]);
  else if (mode === 6) for (let i = 1; i + 1 < list.length; i++) out.push(list[0], list[i], list[i + 1]);
  return out;
}

/**
 * The model's triangles in Second Life axes (metres), one face per material:
 * [{ name, color [r,g,b,a] (sRGB), textured, positions[], normals[], uvs[], indices[] }].
 */
export function gltfFaces(bytes, { zUp = false } = {}) {
  const g = readGltf(bytes);
  const { json } = g;
  const faces = new Map(); // material index -> face
  const skipped = new Set();
  const visit = (ni, parent, depth) => {
    const node = json.nodes?.[ni];
    if (!node || depth > 64) return;
    const world = mul(parent, nodeMatrix(node));
    if (node.mesh !== undefined) addMesh(json.meshes?.[node.mesh], world);
    for (const c of node.children || []) visit(c, world, depth + 1);
  };
  const addMesh = (mesh, m) => {
    if (!mesh) return;
    const { n: nm, flip } = normalMatrix(m);
    for (const prim of mesh.primitives || []) {
      const mode = prim.mode ?? 4;
      if (![4, 5, 6].includes(mode)) {
        skipped.add(mode <= 3 ? "lines and points" : `mode ${mode}`);
        continue;
      }
      if (prim.attributes?.POSITION === undefined) continue;
      const pos = accessor(g, prim.attributes.POSITION);
      const nor = prim.attributes.NORMAL !== undefined ? accessor(g, prim.attributes.NORMAL) : null;
      const uv = prim.attributes.TEXCOORD_0 !== undefined ? accessor(g, prim.attributes.TEXCOORD_0) : null;
      const idx = prim.indices !== undefined ? accessor(g, prim.indices).data : null;
      const tris = triangles(mode, idx, pos.count);
      const key = prim.material ?? -1;
      if (!faces.has(key)) {
        const mat = json.materials?.[key] || {};
        const pbr = mat.pbrMetallicRoughness || {};
        const [r, gg, b, a] = pbr.baseColorFactor || [1, 1, 1, 1];
        faces.set(key, {
          name: mat.name || (key < 0 ? "default" : `material ${key}`),
          color: [toSrgb(r), toSrgb(gg), toSrgb(b), Math.min(1, Math.max(0, a ?? 1))],
          textured: pbr.baseColorTexture !== undefined,
          positions: [], normals: [], uvs: [], indices: [],
        });
      }
      const f = faces.get(key);
      const base = f.positions.length / 3;
      const p0 = f.positions.length;
      for (let v = 0; v < pos.count; v++) {
        const x = pos.data[v * 3], y = pos.data[v * 3 + 1], z = pos.data[v * 3 + 2];
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
        f.positions.push(...(zUp ? [wx, wy, wz] : [wx, -wz, wy]));
        if (nor) {
          const a = nor.data[v * 3], b = nor.data[v * 3 + 1], c = nor.data[v * 3 + 2];
          const nx = nm[0] * a + nm[1] * b + nm[2] * c, ny = nm[3] * a + nm[4] * b + nm[5] * c, nz = nm[6] * a + nm[7] * b + nm[8] * c;
          f.normals.push(...(zUp ? [nx, ny, nz] : [nx, -nz, ny]));
        }
        // glTF's v runs down the picture, Second Life's up
        f.uvs.push(uv ? uv.data[v * 2] : 0, uv ? 1 - uv.data[v * 2 + 1] : 0);
      }
      for (let t = 0; t + 2 < tris.length; t += 3) {
        const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
        if (a >= pos.count || b >= pos.count || c >= pos.count) throw new MeshError("A triangle refers to a vertex that is not there.");
        f.indices.push(base + a, base + (flip ? c : b), base + (flip ? b : c));
      }
      if (!nor) smoothNormals(f, p0 / 3, f.positions.length / 3);
    }
  };
  const scene = json.scenes?.[json.scene ?? 0];
  let roots = scene?.nodes;
  if (!roots) {
    const kids = new Set((json.nodes || []).flatMap((n) => n.children || []));
    roots = (json.nodes || []).map((_, i) => i).filter((i) => !kids.has(i));
  }
  for (const r of roots) visit(r, IDENTITY, 0);
  const list = [...faces.values()].filter((f) => f.indices.length);
  if (!list.length) throw new MeshError(`The model has no triangles${skipped.size ? ` (only ${[...skipped].join(", ")})` : ""}.`);
  if (list.length > MAX_FACES) throw new MeshError(`The model has ${list.length} materials; a Second Life mesh has at most ${MAX_FACES} faces, one per material. Merge materials and send it again.`);
  for (const f of list) {
    const nv = f.positions.length / 3;
    if (nv > MAX_FACE_VERTICES) throw new MeshError(`Material "${f.name}" has ${nv} vertices; a face holds at most ${MAX_FACE_VERTICES}. Simplify the model, or split it over more materials.`);
  }
  return list;
}

/** Normals for vertices [from, to) of a face that came without them: the triangles' around each vertex. */
function smoothNormals(f, from, to) {
  const n = new Float64Array((to - from) * 3);
  const P = f.positions;
  for (let t = 0; t < f.indices.length; t += 3) {
    const [a, b, c] = [f.indices[t], f.indices[t + 1], f.indices[t + 2]];
    if (a < from || a >= to) continue;
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      n[(v - from) * 3] += cx;
      n[(v - from) * 3 + 1] += cy;
      n[(v - from) * 3 + 2] += cz;
    }
  }
  for (let i = 0; i < n.length; i++) f.normals.push(n[i]);
}

// ---- level of detail -----------------------------------------------------------------

/** A face with its vertices snapped to a grid of `cells` per side of the unit cube, merged, and its collapsed triangles dropped. */
export function cluster(face, cells) {
  const nv = face.positions.length / 3;
  const map = new Int32Array(nv);
  const cellOf = new Map();
  const out = { positions: [], normals: [], uvs: [], indices: [] };
  const sums = [];
  for (let v = 0; v < nv; v++) {
    const k = [0, 1, 2].map((a) => Math.min(cells - 1, Math.max(0, Math.floor((face.positions[v * 3 + a] + 0.5) * cells))));
    const key = (k[0] * cells + k[1]) * cells + k[2];
    let i = cellOf.get(key);
    if (i === undefined) {
      i = out.positions.length / 3;
      cellOf.set(key, i);
      out.positions.push(0, 0, 0);
      out.normals.push(face.normals[v * 3], face.normals[v * 3 + 1], face.normals[v * 3 + 2]);
      out.uvs.push(face.uvs[v * 2], face.uvs[v * 2 + 1]);
      sums.push(0);
    }
    for (let a = 0; a < 3; a++) out.positions[i * 3 + a] += face.positions[v * 3 + a];
    sums[i]++;
    map[v] = i;
  }
  for (let i = 0; i < sums.length; i++) for (let a = 0; a < 3; a++) out.positions[i * 3 + a] /= sums[i];
  for (let t = 0; t < face.indices.length; t += 3) {
    const a = map[face.indices[t]], b = map[face.indices[t + 1]], c = map[face.indices[t + 2]];
    if (a !== b && b !== c && a !== c) out.indices.push(a, b, c);
  }
  // a face needs a triangle in every LOD: a degenerate one, as the desktop viewer writes
  if (!out.indices.length) out.indices.push(0, 0, 0);
  return out;
}

// ---- writing the asset -----------------------------------------------------------------

function u16s(values) {
  const b = new Uint8Array(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    b[i * 2] = v & 0xff;
    b[i * 2 + 1] = (v >> 8) & 0xff;
  }
  return b;
}

function range(values, n) {
  const min = new Array(n).fill(Infinity), max = new Array(n).fill(-Infinity);
  for (let i = 0; i < values.length; i++) {
    const k = i % n;
    if (values[i] < min[k]) min[k] = values[i];
    if (values[i] > max[k]) max[k] = values[i];
  }
  for (let k = 0; k < n; k++) if (!(max[k] > min[k])) max[k] = min[k] + 1e-6;
  return { min, max };
}

const quant = (v, lo, hi) => Math.min(65535, Math.max(0, Math.round(((v - lo) / (hi - lo)) * 65535)));

function encodeFace(f) {
  const P = range(f.positions, 3), T = range(f.uvs, 2);
  const nv = f.positions.length / 3;
  const pos = new Array(nv * 3), nor = new Array(nv * 3), tc = new Array(nv * 2);
  for (let v = 0; v < nv; v++) {
    let nx = f.normals[v * 3], ny = f.normals[v * 3 + 1], nz = f.normals[v * 3 + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    [nx, ny, nz] = [nx / l, ny / l, nz / l];
    for (let k = 0; k < 3; k++) pos[v * 3 + k] = quant(f.positions[v * 3 + k], P.min[k], P.max[k]);
    nor[v * 3] = quant(nx, -1, 1);
    nor[v * 3 + 1] = quant(ny, -1, 1);
    nor[v * 3 + 2] = quant(nz, -1, 1);
    for (let k = 0; k < 2; k++) tc[v * 2 + k] = quant(f.uvs[v * 2 + k], T.min[k], T.max[k]);
  }
  return {
    PositionDomain: { Min: P.min, Max: P.max },
    Position: u16s(pos),
    Normal: u16s(nor),
    TexCoord0Domain: { Min: T.min, Max: T.max },
    TexCoord0: u16s(tc),
    TriangleList: u16s(f.indices),
  };
}

const LOD_CELLS = { medium_lod: 48, low_lod: 16, lowest_lod: 6 };

/**
 * A glTF model as a Second Life mesh asset.
 * options: zUp (the model is Z up already), scale (a number), lod ("auto" | "same")
 * Returns { asset, scale [x,y,z] metres, faces [{ name, color, textured, triangles, vertices }], lods { name: triangles } }.
 */
export function gltfToMesh(bytes, { zUp = false, scale = 1, lod = "auto" } = {}) {
  const faces = gltfFaces(bytes, { zUp });
  // normalize into the unit cube round the centre; the instance scale restores the size
  const all = range(faces.flatMap((f) => f.positions), 3);
  const centre = [0, 1, 2].map((k) => (all.min[k] + all.max[k]) / 2);
  const extent = [0, 1, 2].map((k) => Math.max(all.max[k] - all.min[k], 1e-4));
  const size = extent.map((e) => e * scale);
  const big = size.findIndex((s) => s > MAX_SIDE);
  if (big >= 0) throw new MeshError(`The model is ${size.map((s) => +s.toFixed(2)).join(" × ")} m; a mesh is at most ${MAX_SIDE} m on a side. Set options.scale (glTF units are metres).`);
  const high = faces.map((f) => {
    const positions = f.positions.map((p, i) => (p - centre[i % 3]) / extent[i % 3]);
    // normals go with the inverse of that scaling
    const normals = f.normals.map((n, i) => n * extent[i % 3]);
    return { positions, normals, uvs: f.uvs, indices: f.indices };
  });
  const lods = { high_lod: high };
  for (const [name, cells] of Object.entries(LOD_CELLS)) lods[name] = lod === "same" ? high : high.map((f) => cluster(f, cells));

  // physics: one convex hull, the bounding box
  const corners = [];
  for (const x of [0, 65535]) for (const y of [0, 65535]) for (const z of [0, 65535]) corners.push(x, y, z);
  const blocks = [["physics_convex", { Min: [-0.5, -0.5, -0.5], Max: [0.5, 0.5, 0.5], BoundingVerts: u16s(corners) }]];
  for (const name of ["lowest_lod", "low_lod", "medium_lod", "high_lod"]) blocks.push([name, lods[name].map(encodeFace)]);
  const header = {};
  const parts = [];
  let offset = 0;
  for (const [name, value] of blocks) {
    const z = zlibSync(toBinary(value), { level: 9 });
    header[name] = { offset, size: z.length };
    parts.push(z);
    offset += z.length;
  }
  const head = toBinary(header);
  const asset = new Uint8Array(head.length + offset);
  asset.set(head, 0);
  let o = head.length;
  for (const p of parts) {
    asset.set(p, o);
    o += p.length;
  }
  return {
    asset,
    scale: size.map((s) => Math.max(MIN_SIDE, s)),
    faces: faces.map((f, i) => ({ face: i, name: f.name, color: f.color.map((c) => +c.toFixed(3)), textured: f.textured, triangles: f.indices.length / 3, vertices: f.positions.length / 3 })),
    lods: Object.fromEntries(Object.entries(lods).map(([k, fs]) => [k, fs.reduce((t, f) => t + f.indices.length / 3, 0)])),
  };
}
