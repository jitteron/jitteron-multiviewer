// glTF models made into Second Life mesh assets for MCP uploads (client/src/mcp/mesh.js),
// read back with the renderer's own mesh decoder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gltfToMesh, gltfFaces, MeshError } from "../client/src/mcp/mesh.js";
import { parseMeshHeader, decodeLod, LODS } from "../client/src/world/mesh.js";
import { glb, gltfText, box, grid } from "./glb.js";

const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;

function decode(asset) {
  const { header, headerSize } = parseMeshHeader(asset);
  return { header, lods: Object.fromEntries(LODS.map((l) => [l, decodeLod(asset, headerSize, header[l])])) };
}

test("mesh: a two-material box becomes two faces, Z up, normalized, with its size as the scale", () => {
  // glTF: 2 m wide (x), 1 m tall (y up), 4 m deep (z), standing on the ground
  const model = glb({
    prims: [{ ...box([-1, 0, -2], [1, 1, 2]), material: 0 }, { ...box([-0.5, 0, -0.5], [0.5, 1, 0.5]), material: 1 }],
    materials: [{ name: "Wood", color: [0.5, 0.25, 0, 1] }, { name: "Glass", color: [1, 1, 1, 0.5], textured: true }],
  });
  const m = gltfToMesh(model);
  assert.deepEqual(m.scale.map((v) => +v.toFixed(3)), [2, 4, 1], "SL x, y (glTF −z), z (glTF y)");
  assert.equal(m.faces.length, 2);
  assert.equal(m.faces[0].name, "Wood");
  assert.ok(near(m.faces[0].color[0], 0.735) && near(m.faces[0].color[1], 0.537), "linear colour turned to sRGB");
  assert.equal(m.faces[1].color[3], 0.5);
  assert.equal(m.faces[1].textured, true);
  assert.equal(m.lods.high_lod, 24);

  const { header, lods } = decode(m.asset);
  for (const k of ["high_lod", "medium_lod", "low_lod", "lowest_lod", "physics_convex"]) assert.ok(header[k]?.size > 0, k);
  const [wood] = lods.high_lod;
  assert.equal(wood.indices.length, 36);
  for (const v of wood.positions) assert.ok(v >= -0.5001 && v <= 0.5001);
  // glTF corner (1, 1, -2): SL (1, 2, 1) in metres, the centre (0, 0, 0.5): normalized (0.5, 0.5, 0.5)
  let found = false;
  for (let i = 0; i < wood.positions.length; i += 3) if (near(wood.positions[i], 0.5) && near(wood.positions[i + 1], 0.5) && near(wood.positions[i + 2], 0.5)) found = true;
  assert.ok(found);
  // glTF's top (+y) is SL's +z
  const top = [];
  for (let i = 0; i < wood.normals.length; i += 3) if (near(wood.normals[i + 2], 1)) top.push(i / 3);
  assert.equal(top.length, 4);
  // v is flipped: glTF v 0 is SL v 1
  assert.ok(wood.uvs.some((v, i) => i % 2 === 1 && near(v, 1)));
});

test("mesh: zUp keeps the axes; scale multiplies; winding stays outward through a mirroring node", () => {
  const m = gltfToMesh(glb({ prims: [box([0, 0, 0], [1, 2, 3])] }), { zUp: true, scale: 2 });
  assert.deepEqual(m.scale.map((v) => +v.toFixed(3)), [2, 4, 6]);

  const mirrored = gltfFaces(glb({ prims: [box([0, 0, 0], [1, 1, 1])], nodes: [{ mesh: 0, scale: [-1, 1, 1] }] }), { zUp: true })[0];
  const P = mirrored.positions, N = mirrored.normals, I = mirrored.indices;
  // the cross product of each triangle points along its normal
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t], I[t + 1], I[t + 2]];
    const u = [0, 1, 2].map((k) => P[b * 3 + k] - P[a * 3 + k]), v = [0, 1, 2].map((k) => P[c * 3 + k] - P[a * 3 + k]);
    const cr = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    assert.ok(cr[0] * N[a * 3] + cr[1] * N[a * 3 + 1] + cr[2] * N[a * 3 + 2] > 0, `triangle ${t / 3} faces out`);
  }
});

test("mesh: lower LODs of a dense model have fewer triangles; lod same keeps them all", () => {
  const model = glb({ prims: [grid(60, 4)] });
  const auto = gltfToMesh(model);
  assert.equal(auto.lods.high_lod, 7200);
  assert.ok(auto.lods.medium_lod < auto.lods.high_lod);
  assert.ok(auto.lods.low_lod < auto.lods.medium_lod);
  assert.ok(auto.lods.lowest_lod < auto.lods.low_lod && auto.lods.lowest_lod >= 1);
  const { lods } = decode(auto.asset);
  assert.equal(lods.lowest_lod[0].indices.length / 3, auto.lods.lowest_lod);
  assert.ok(lods.high_lod[0].normals.some((n) => Math.abs(n) > 0.5), "normals made for a model without them");
  const same = gltfToMesh(model, { lod: "same" });
  assert.equal(same.lods.lowest_lod, 7200);
});

test("mesh: a .gltf with an embedded buffer is read; other files are refused with the reason", () => {
  assert.equal(gltfToMesh(gltfText({ prims: [box([0, 0, 0], [1, 1, 1])] })).faces.length, 1);
  const external = new TextEncoder().encode(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "model.bin", byteLength: 4 }] }));
  assert.throws(() => gltfToMesh(external), /separate file \(model\.bin\)/);
  assert.throws(() => gltfToMesh(new TextEncoder().encode("hello")), /not a glTF model/);
  assert.throws(() => gltfToMesh(glb({ prims: [box([0, 0, 0], [1, 1, 1])], extensionsRequired: ["KHR_draco_mesh_compression"] })), /compressed with KHR_draco/);
  const nine = glb({ prims: Array.from({ length: 9 }, (_, i) => box([i, 0, 0], [i + 0.5, 1, 1], i)), materials: Array.from({ length: 9 }, (_, i) => ({ name: `m${i}` })) });
  assert.throws(() => gltfToMesh(nine), (e) => e instanceof MeshError && /9 materials; .* at most 8 faces/.test(e.message));
  assert.throws(() => gltfToMesh(glb({ prims: [box([0, 0, 0], [100, 1, 1])] })), /at most 64 m on a side/);
});
