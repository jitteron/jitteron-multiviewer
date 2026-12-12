// Builds small glTF 2.0 models (.glb or .gltf with a data: URI) for the mesh upload tests.

/**
 * prims: [{ positions: number[], normals?: number[], uvs?: number[], indices: number[], material?: number }]
 * materials: [{ name, color: [r, g, b, a] (linear) }]
 * nodes: optional glTF nodes (default: one node with the mesh)
 */
export function gltf({ prims, materials = [], nodes, extensionsRequired }) {
  const chunks = [];
  let length = 0;
  const views = [], accessors = [];
  const add = (array, type, componentType, target) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const pad = (4 - (length % 4)) % 4;
    if (pad) chunks.push(new Uint8Array(pad)), (length += pad);
    views.push({ buffer: 0, byteOffset: length, byteLength: bytes.length, ...(target ? { target } : {}) });
    chunks.push(bytes);
    length += bytes.length;
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3 }[type];
    accessors.push({ bufferView: views.length - 1, componentType, count: array.length / n, type });
    return accessors.length - 1;
  };
  const primitives = prims.map((p) => {
    const attributes = { POSITION: add(new Float32Array(p.positions), "VEC3", 5126, 34962) };
    if (p.normals) attributes.NORMAL = add(new Float32Array(p.normals), "VEC3", 5126, 34962);
    if (p.uvs) attributes.TEXCOORD_0 = add(new Float32Array(p.uvs), "VEC2", 5126, 34962);
    const indices = add(new Uint16Array(p.indices), "SCALAR", 5123, 34963);
    return { attributes, indices, ...(p.material !== undefined ? { material: p.material } : {}) };
  });
  const bin = new Uint8Array(length + ((4 - (length % 4)) % 4));
  let o = 0;
  for (const c of chunks) bin.set(c, o), (o += c.length);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: nodes || [{ mesh: 0 }],
    meshes: [{ primitives }],
    materials: materials.map((m) => ({ name: m.name, pbrMetallicRoughness: { baseColorFactor: m.color || [1, 1, 1, 1], ...(m.textured ? { baseColorTexture: { index: 0 } } : {}) } })),
    buffers: [{ byteLength: bin.length }],
    bufferViews: views,
    accessors,
    ...(extensionsRequired ? { extensionsRequired } : {}),
  };
  return { json, bin };
}

export function glb(model) {
  const { json, bin } = gltf(model);
  let text = new TextEncoder().encode(JSON.stringify(json));
  const jpad = (4 - (text.length % 4)) % 4;
  const jsonChunk = new Uint8Array(text.length + jpad).fill(0x20);
  jsonChunk.set(text);
  const total = 12 + 8 + jsonChunk.length + 8 + bin.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonChunk.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  const b = 20 + jsonChunk.length;
  dv.setUint32(b, bin.length, true);
  dv.setUint32(b + 4, 0x004e4942, true);
  out.set(bin, b + 8);
  return out;
}

/** The same model as a .gltf with its buffer as a data: URI. */
export function gltfText(model) {
  const { json, bin } = gltf(model);
  json.buffers[0].uri = `data:application/octet-stream;base64,${Buffer.from(bin).toString("base64")}`;
  return new TextEncoder().encode(JSON.stringify(json));
}

/** An axis-aligned box from min to max: 6 sides, 4 vertices each; sides 0..2 (−x, +x, −y) and 3..5 (+y, −z, +z). */
export function box([x0, y0, z0], [x1, y1, z1], material) {
  const P = [], N = [], U = [], I = [];
  const quad = (corners, n) => {
    const b = P.length / 3;
    for (const c of corners) P.push(...c), N.push(...n);
    U.push(0, 0, 1, 0, 1, 1, 0, 1);
    I.push(b, b + 1, b + 2, b, b + 2, b + 3);
  };
  quad([[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0]], [-1, 0, 0]);
  quad([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], [1, 0, 0]);
  quad([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], [0, -1, 0]);
  quad([[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]], [0, 1, 0]);
  quad([[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]], [0, 0, -1]);
  quad([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1]);
  return { positions: P, normals: N, uvs: U, indices: I, ...(material !== undefined ? { material } : {}) };
}

/** A flat grid of n × n squares in the XZ plane (glTF's ground), without normals. */
export function grid(n, size = 1, material) {
  const P = [], U = [], I = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) P.push((i / n - 0.5) * size, Math.sin(i + j) * 0.01, (j / n - 0.5) * size), U.push(i / n, j / n);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      I.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
    }
  return { positions: P, uvs: U, indices: I, ...(material !== undefined ? { material } : {}) };
}
