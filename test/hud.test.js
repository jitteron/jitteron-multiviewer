import { test } from "node:test";
import assert from "node:assert/strict";

const { surfaceST, parseTextureAnim, textureAnimFrame, TEXANIM } = await import("../client/src/world/objects.js");
const { surfaceInfo } = await import("../client/src/session/agent.js");

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

/** The texture transform setFaces bakes into UVs. */
function bake([s, t], f) {
  const cs = Math.cos(f.rotation), sn = Math.sin(f.rotation);
  const u = s - 0.5, v = t - 0.5;
  return [(u * cs + v * sn) * f.repeatU + 0.5 + f.offsetU, (-u * sn + v * cs) * f.repeatV + 0.5 + f.offsetV];
}

test("touch ST undoes the face's repeats, offsets and rotation", () => {
  const face = { repeatU: 3, repeatV: -2, offsetU: 0.25, offsetV: -0.1, rotation: 0.7 };
  for (const st of [[0, 0], [1, 1], [0.3, 0.8]]) {
    const back = surfaceST(bake(st, face), face);
    close(back[0], st[0]);
    close(back[1], st[1]);
  }
});

test("touch surface info carries face, UV, ST and position", () => {
  const [s] = surfaceInfo({ position: [1, 2, 3] }, 4, { uv: [0.5, 0.25], st: [0.1, 0.2], position: [0, 0.1, 0.2], normal: [-1, 0, 0], binormal: [0, 0, 1] });
  assert.equal(s.FaceIndex, 4);
  assert.deepEqual(s.UVCoord, [0.5, 0.25, 0]);
  assert.deepEqual(s.STCoord, [0.1, 0.2, 0]);
  assert.deepEqual(s.Position, [0, 0.1, 0.2]);
  assert.deepEqual(s.Normal, [-1, 0, 0]);
  const [d] = surfaceInfo({ position: [1, 2, 3] }, 0, null);
  assert.deepEqual(d.Position, [1, 2, 3], "without a pick: the object's position");
});

function animBytes(mode, face, sx, sy, start, length, rate) {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  b[0] = mode;
  dv.setInt8(1, face);
  b[2] = sx;
  b[3] = sy;
  dv.setFloat32(4, start, true);
  dv.setFloat32(8, length, true);
  dv.setFloat32(12, rate, true);
  return b;
}

test("texture animation block", () => {
  const a = parseTextureAnim(animBytes(TEXANIM.ON | TEXANIM.LOOP, -1, 4, 2, 0, 0, 8));
  assert.deepEqual(a, { mode: 3, face: -1, sizeX: 4, sizeY: 2, start: 0, length: 0, rate: 8 });
  assert.equal(parseTextureAnim(animBytes(0, -1, 4, 2, 0, 0, 8)), null, "off");
  assert.equal(parseTextureAnim(new Uint8Array(0)), null);
});

test("flipbook frames step through the grid row by row and loop", () => {
  const a = { mode: TEXANIM.ON | TEXANIM.LOOP, face: -1, sizeX: 4, sizeY: 2, start: 0, length: 0, rate: 8 };
  const f0 = textureAnimFrame(a, 0);
  close(f0.scaleS, 0.25);
  close(f0.scaleT, 0.5);
  close(f0.offS, -0.375); // first cell, top row
  close(f0.offT, 0.25);
  const f5 = textureAnimFrame(a, 5 / 8); // frame 5: second row, second column
  close(f5.offS, -0.375 + 0.25);
  close(f5.offT, 0.25 - 0.5);
  const again = textureAnimFrame(a, 8 / 8); // 8 frames: back to the first
  close(again.offS, f0.offS);
  close(again.offT, f0.offT);
  // without LOOP it stops on the last frame
  const last = textureAnimFrame({ ...a, mode: TEXANIM.ON }, 100);
  close(last.offS, -0.375 + 0.75);
  close(last.offT, -0.25);
});

test("smooth scrolling, rotation and scale", () => {
  const scroll = textureAnimFrame({ mode: TEXANIM.ON | TEXANIM.LOOP | TEXANIM.SMOOTH, face: 0, sizeX: 1, sizeY: 1, start: 0, length: 1, rate: 0.5 }, 0.5);
  close(scroll.offS, 0.25); // half a cell per second: a quarter across after half a second
  const rot = textureAnimFrame({ mode: TEXANIM.ON | TEXANIM.LOOP | TEXANIM.SMOOTH | TEXANIM.ROTATE, face: -1, sizeX: 1, sizeY: 1, start: 0, length: Math.PI * 2, rate: 1 }, 1.5);
  close(rot.rot, 1.5);
  assert.equal(rot.offS, null, "rotation keeps the face's offsets");
  const sc = textureAnimFrame({ mode: TEXANIM.ON | TEXANIM.SMOOTH | TEXANIM.SCALE, face: -1, sizeX: 0, sizeY: 0, start: 1, length: 3, rate: 1 }, 1);
  close(sc.scaleS, 2);
});
