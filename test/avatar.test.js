import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseAnim, parseSkeleton, parseLLM, jointRenderList } from "../client/src/avatar/formats.js";
import { decodeWeights } from "../client/src/world/mesh.js";
import { encodeAnim } from "./anim-encode.js";

test("anim roundtrip", () => {
  const s = Math.sin(Math.PI / 8), c = Math.cos(Math.PI / 8);
  const bytes = encodeAnim({ priority: 3, duration: 2, joints: [{ name: "mShoulderLeft", rot: [{ t: 0, q: [0, 0, 0, 1] }, { t: 2, q: [s, 0, 0, c] }] }, { name: "mPelvis", pos: [{ t: 1, v: [0, 0, -0.5] }] }] });
  const a = parseAnim(bytes);
  assert.equal(a.priority, 3);
  assert.equal(a.duration, 2);
  assert.ok(a.loop);
  assert.equal(a.joints.length, 2);
  assert.equal(a.joints[0].name, "mShoulderLeft");
  assert.ok(Math.abs(a.joints[0].rot[1].q[0] - s) < 1e-3 && Math.abs(a.joints[0].rot[1].q[3] - c) < 1e-3);
  assert.ok(Math.abs(a.joints[1].pos[0].v[2] + 0.5) < 1e-3);
  assert.ok(Math.abs(a.joints[1].pos[0].t - 1) < 1e-3);
});

test("mesh skin weights", () => {
  // v0: joint 2 full weight then 0xFF; v1: four influences
  const bin = Uint8Array.from([2, 0xff, 0xff, 0xff, 0, 0x00, 0x80, 1, 0x00, 0x80, 3, 0x00, 0x40, 4, 0x00, 0x40]);
  const { skinIndex, skinWeight } = decodeWeights(bin, 2);
  assert.equal(skinIndex[0], 2);
  assert.ok(Math.abs(skinWeight[0] - 1) < 1e-6);
  assert.deepEqual(Array.from(skinIndex.slice(4, 8)), [0, 1, 3, 4]);
  assert.ok(Math.abs(skinWeight.slice(4, 8).reduce((a, b) => a + b, 0) - 1) < 1e-6);
});

const dir = new URL("../server/data/character/", import.meta.url);
test("system avatar files", { skip: !fs.existsSync(dir) }, () => {
  const sk = parseSkeleton(fs.readFileSync(new URL("avatar_skeleton.xml", dir), "utf8"));
  assert.equal(sk.root.name, "mRoot");
  assert.ok(sk.bones.has("mPelvis") && sk.bones.size > 100);
  const lower = parseLLM(fs.readFileSync(new URL("avatar_lower_body.llm", dir)));
  const list = jointRenderList(sk, lower.jointNames);
  // weights are "index.fraction" into this list
  assert.ok(Math.max(...lower.weights) <= list.length - 1 + 1e-6);
  assert.equal(list[0].bone.name, "mRoot");
});

test("visual params: order, drivers, sex", { skip: !fs.existsSync(dir) }, async () => {
  const { ShapeTable, morphMesh } = await import("../client/src/avatar/shape.js");
  const params = JSON.parse(fs.readFileSync(new URL("visual_params.json", dir), "utf8"));
  const t = new ShapeTable(params);
  assert.equal(t.transmitted.length, 253);
  assert.deepEqual(t.transmitted, [...t.transmitted].sort((a, b) => a - b));
  // default shape has no "male" and a default height
  const def = t.resolve(null);
  assert.equal(def.male, false);
  // male + tall from bytes
  const bytes = t.transmitted.map((id) => {
    const d = t.byId.get(id)[0];
    const v = id === 80 ? d.max : id === 33 ? d.max : d.def;
    return Math.round(((v - d.min) / (d.max - d.min)) * 255);
  });
  const male = t.resolve(Uint8Array.from(bytes));
  assert.equal(male.male, true);
  // Height (33) scales the legs: some bone must have grown along z
  const grow = [...male.bones.values()].some((b) => b.scale[2] > 0.01);
  assert.ok(grow);
  // morphs apply to the base mesh
  const head = parseLLM(fs.readFileSync(new URL("avatar_head.llm", dir)));
  const out = morphMesh(head, male.morphs.get("avatar_head.llm"));
  let moved = 0;
  for (let i = 0; i < out.positions.length; i++) if (Math.abs(out.positions[i] - head.coords[i]) > 1e-4) moved++;
  assert.ok(moved > 100, `moved ${moved}`);
});

test("physics: a jolt moves the driven volumes, at rest nothing", { skip: !fs.existsSync(dir) }, async () => {
  const THREE = await import("three");
  const { ShapeTable } = await import("../client/src/avatar/shape.js");
  const { AvatarPhysics } = await import("../client/src/avatar/physics.js");
  const t = new ShapeTable(JSON.parse(fs.readFileSync(new URL("visual_params.json", dir), "utf8")));
  // physics worn: breast up/down max effect and spring
  const w = t.weights(null);
  w.set(t.param("Breast_Physics_UpDown_Max_Effect").id, 2);
  w.set(t.param("Breast_Physics_UpDown_Gain").id, 50);
  const ph = new AvatarPhysics(t);
  ph.setShape(w, false);
  assert.ok(ph.active);
  const chest = new THREE.Bone();
  chest.updateMatrixWorld();
  const bones = new Map([["mChest", chest], ["mPelvis", new THREE.Bone()]]);
  ph.step(1 / 30, bones);
  let moved = 0;
  for (let i = 0; i < 20; i++) {
    chest.position.z = i % 2 ? 0.1 : -0.1; // shake the chest
    chest.updateMatrixWorld();
    const out = ph.step(1 / 30, bones);
    moved = Math.max(moved, Math.abs(out.get("LEFT_PEC")?.offset[2] || 0));
  }
  assert.ok(moved > 0.001, `moved ${moved}`);
  // a male avatar ignores female-only physics
  ph.setShape(w, true);
  assert.equal(ph.step(1 / 30, bones).has("LEFT_PEC"), false);
});

test("skeleton includes collision volumes; hand pose morphs exist", { skip: !fs.existsSync(dir) }, () => {
  const sk = parseSkeleton(fs.readFileSync(new URL("avatar_skeleton.xml", dir), "utf8"));
  for (const n of ["LEFT_PEC", "RIGHT_PEC", "BELLY", "BUTT", "PELVIS"]) assert.ok(sk.bones.get(n)?.volume, n);
  // volumes stay out of the system meshes' joint lists
  const upper = parseLLM(fs.readFileSync(new URL("avatar_upper_body.llm", dir)));
  assert.ok(jointRenderList(sk, upper.jointNames).every((e) => !e.bone.volume));
  for (const n of ["Hands_Relaxed", "Hands_Fist", "Hands_Point", "Hands_Typing"]) assert.ok(upper.morphs.has(n), n);
});

test("rigged mesh asset roundtrip (weights, skin, joint overrides)", async () => {
  const { encodeMesh, translation } = await import("./mesh-encode.js");
  const { decodeMesh } = await import("../client/src/world/mesh.js");
  const bytes = encodeMesh(
    [{ positions: [[0, 0, 0], [1, 0, 0], [0, 1, 2]], triangles: [[0, 1, 2]], weights: [[[0, 1]], [[0, 0.5], [1, 0.5]], [[1, 1]]] }],
    { jointNames: ["mChest", "mNeck"], inverseBind: [translation(0, 0, -1.3), translation(0, 0, -1.6)], bindShape: translation(0, 0, 0), altInverseBind: [translation(0, 0, 0.2), translation(0, 0, 0.4)], pelvisOffset: 0.05, lockScale: true },
  );
  const m = decodeMesh(new Uint8Array(bytes));
  assert.equal(m.faces.length, 1);
  const f = m.faces[0];
  assert.ok(Math.abs(f.positions[7] - 1) < 1e-3 && Math.abs(f.positions[8] - 2) < 1e-3);
  assert.deepEqual(Array.from(f.skinIndex.slice(4, 6)), [0, 1]);
  assert.ok(Math.abs(f.skinWeight[4] - 0.5) < 1e-3);
  assert.deepEqual(m.skin.jointNames, ["mChest", "mNeck"]);
  assert.equal(m.skin.altInverseBind[1][14], 0.4);
  assert.ok(m.skin.lockScale);
  assert.ok(Math.abs(m.skin.pelvisOffset - 0.05) < 1e-9);
});
