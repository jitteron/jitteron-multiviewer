import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrim } from "../client/src/world/volume.js";

const base = { pathCurve: 0x10, pathBegin: 0, pathEnd: 1, pathScaleX: 1, pathScaleY: 1, pathShearX: 0, pathShearY: 0, pathTwist: 0, pathTwistBegin: 0, pathRadiusOffset: 0, pathTaperX: 0, pathTaperY: 0, pathRevolutions: 1, pathSkew: 0, profileCurve: 1, profileBegin: 0, profileEnd: 1, profileHollow: 0 };
function bbox(faces) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const f of faces) for (let i = 0; i < f.positions.length; i += 3) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], f.positions[i + k]); mx[k] = Math.max(mx[k], f.positions[i + k]); }
  return [mn.map((v) => +v.toFixed(3)), mx.map((v) => +v.toFixed(3))];
}
test("box", () => {
  const f = generatePrim(base);
  assert.equal(f.length, 6);
  assert.deepEqual(bbox(f), [[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]]);
  for (const x of f) assert.ok(x.indices.length > 0);
});
test("hollow cut box", () => {
  const f = generatePrim({ ...base, profileHollow: 0.5, profileBegin: 0.125, profileEnd: 0.875 });
  // top, 4 outer (cut shortens 2 sides), inner, bottom, 2 cuts
  assert.equal(f.length, 9);
});
test("cylinder", () => {
  const f = generatePrim({ ...base, profileCurve: 0 });
  assert.equal(f.length, 3);
  assert.deepEqual(bbox(f), [[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]]);
});
test("sphere", () => {
  const f = generatePrim({ ...base, pathCurve: 0x20, profileCurve: 5 });
  assert.equal(f.length, 1);
  const [mn, mx] = bbox(f);
  for (let k = 0; k < 3; k++) { assert.ok(Math.abs(mn[k] + 0.5) < 0.02, `min ${k} ${mn[k]}`); assert.ok(Math.abs(mx[k] - 0.5) < 0.02, `max ${k} ${mx[k]}`); }
});
test("torus", () => {
  const f = generatePrim({ ...base, pathCurve: 0x20, profileCurve: 0, pathScaleY: 0.25 });
  assert.equal(f.length, 1);
  console.log(bbox(f));
});

test("sculpt sphere map builds a sphere", async () => {
  const { generateSculpt } = await import("../client/src/world/volume.js");
  // a standard sphere sculpt map: u = longitude, v = latitude
  const w = 64, h = 64, px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const lon = (x / w) * Math.PI * 2, lat = (y / (h - 1)) * Math.PI - Math.PI / 2;
    const o = (y * w + x) * 4;
    px[o] = Math.round((Math.cos(lat) * Math.cos(lon) * 0.5 + 0.5) * 255);
    px[o + 1] = Math.round((Math.cos(lat) * Math.sin(lon) * 0.5 + 0.5) * 255);
    px[o + 2] = Math.round((Math.sin(lat) * 0.5 + 0.5) * 255);
    px[o + 3] = 255;
  }
  const [f] = generateSculpt(px, w, h, 1, false, false);
  assert.equal(f.positions.length / 3, 32 * 32);
  let mn = [9, 9, 9], mx = [-9, -9, -9];
  for (let i = 0; i < f.positions.length; i += 3) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], f.positions[i + k]); mx[k] = Math.max(mx[k], f.positions[i + k]); }
  for (let k = 0; k < 3; k++) assert.ok(mx[k] - mn[k] > 0.9, `axis ${k} spans ${mx[k] - mn[k]}`);
  // the poles collapse to one point per row
  const z0 = f.positions[2];
  for (let c = 1; c < 32; c++) assert.equal(f.positions[c * 3 + 2], z0);
  // a small map limits the grid to a quarter of its pixels
  assert.equal(generateSculpt(px.subarray(0, 16 * 16 * 4), 16, 16, 1, false, false)[0].positions.length / 3, 64);
});
