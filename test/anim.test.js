// BVH files made into Second Life animations, and .anim files checked, for MCP
// uploads (client/src/mcp/anim.js), read back with the renderer's own parser.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bvhToAnim, checkAnim, readAnim, toAnimation, isBvh, parseBvh, jointNames, AnimError } from "../client/src/mcp/anim.js";
import { parseAnim, parseSkeleton } from "../client/src/avatar/formats.js";

const near = (a, b, eps = 2e-3) => Math.abs(a - b) <= eps;
const nearQ = (q, e, eps = 2e-3) => {
  // q and -q are the same rotation
  const s = Math.sign(q[3] || 1) * Math.sign(e[3] || 1);
  return q.every((v, i) => near(v, s * e[i], eps));
};

/** A BVH file: joints [{ name, parent, channels }] (the first is the root) and frames of values. */
function bvh({ joints, frames, frameTime = 1 / 30 }) {
  const kids = (p) => joints.filter((j) => j.parent === p);
  const block = (j, depth) => {
    const pad = "  ".repeat(depth);
    const lines = [`${pad}${depth ? "JOINT" : "ROOT"} ${j.name}`, `${pad}{`, `${pad}  OFFSET 0 1 0`, `${pad}  CHANNELS ${j.channels.length} ${j.channels.join(" ")}`];
    const ch = kids(j.name);
    if (ch.length) for (const c of ch) lines.push(block(c, depth + 1));
    else lines.push(`${pad}  End Site`, `${pad}  {`, `${pad}    OFFSET 0 1 0`, `${pad}  }`);
    lines.push(`${pad}}`);
    return lines.join("\n");
  };
  return `HIERARCHY\n${block(joints[0], 0)}\nMOTION\nFrames: ${frames.length}\nFrame Time: ${frameTime}\n${frames.map((f) => f.join(" ")).join("\n")}\n`;
}
const ROOT6 = ["Xposition", "Yposition", "Zposition", "Zrotation", "Xrotation", "Yrotation"];
const ZXY = ["Zrotation", "Xrotation", "Yrotation"];
const figure = (frames, extra = {}) => bvh({
  joints: [
    { name: "hip", channels: ROOT6 },
    { name: "abdomen", parent: "hip", channels: ZXY },
    { name: "chest", parent: "abdomen", channels: ZXY },
    { name: "lThigh", parent: "hip", channels: ZXY },
  ],
  frames,
  ...extra,
});
const still = [0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const read = (r) => parseAnim(r.anim);
const joint = (a, name) => a.joints.find((j) => j.name === name);

test("bvh: Poser names become bones, BVH axes become Second Life's, the first frame is not played", () => {
  // abdomen rolls 60° about BVH z (forward); the hip walks 20 inches forward (BVH +z)
  const frames = [still, still, [0, 40, 10, 0, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0], [0, 40, 20, 0, 0, 0, 60, 0, 0, 0, 0, 0, 0, 0, 0]];
  const r = bvhToAnim(figure(frames, { frameTime: 0.5 }), { reduce: false });
  assert.equal(r.format, "bvh");
  assert.equal(r.frames, 4);
  assert.equal(r.duration, 1, "frames 1..3 at 0.5 s: two steps");
  assert.deepEqual(r.joints, ["mPelvis", "mTorso"]);
  assert.deepEqual(r.still, ["mChest", "mHipLeft"], "joints that never move are left out");
  assert.equal(r.priority, 3);
  assert.equal(r.loop, false);

  const a = read(r);
  assert.equal(a.duration, 1);
  const torso = joint(a, "mTorso");
  assert.deepEqual(torso.rot.map((k) => +k.t.toFixed(3)), [0, 0.5, 1]);
  // a roll about the forward axis: SL x
  assert.ok(nearQ(torso.rot[2].q, [Math.sin(Math.PI / 6), 0, 0, Math.cos(Math.PI / 6)]), String(torso.rot[2].q));
  const hip = joint(a, "mPelvis");
  assert.ok(hip.pos.at(-1).v.every((v, i) => near(v, [0.508, 0, 0][i])), "20 inches forward: SL +x");
  assert.equal(joint(a, "mHipLeft"), undefined);
});

test("bvh: rotation channels apply in the order listed; each axis maps to Second Life's", () => {
  const one = (channels, values) => {
    const r = bvhToAnim(bvh({ joints: [{ name: "hip", channels: ["Xposition", "Yposition", "Zposition"] }, { name: "neck", parent: "hip", channels }], frames: [[0, 0, 0, 0, 0, 0], [0, 0, 0, ...values]] }));
    return joint(read(r), "mNeck").rot[0].q;
  };
  const s = Math.SQRT1_2;
  assert.ok(nearQ(one(["Xrotation", "Yrotation", "Zrotation"], [90, 0, 0]), [0, s, 0, s]), "BVH x is SL y");
  assert.ok(nearQ(one(["Xrotation", "Yrotation", "Zrotation"], [0, 90, 0]), [0, 0, s, s]), "BVH y (up) is SL z");
  assert.ok(nearQ(one(["Xrotation", "Yrotation", "Zrotation"], [0, 0, 90]), [s, 0, 0, s]), "BVH z (forward) is SL x");
  // X then Y (listed first is outermost): Rx(90)·Ry(90) ≠ Ry(90)·Rx(90)
  const xy = one(["Xrotation", "Yrotation", "Zrotation"], [90, 90, 0]);
  const yx = one(["Yrotation", "Xrotation", "Zrotation"], [90, 90, 0]);
  assert.ok(nearQ(xy, [0.5, 0.5, 0.5, 0.5]), String(xy));
  assert.ok(nearQ(yx, [-0.5, 0.5, 0.5, 0.5]), String(yx));
});

test("bvh: the hip's rotation and position are relative to the first frame", () => {
  // the figure starts turned 90° (yaw about BVH y) and 10 inches up; then turns 30° more and steps forward in its own frame
  const f0 = [5, 50, 0, 0, 0, 90, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const f1 = [5, 50, 0, 0, 0, 120, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const f2 = [5 + 10, 50, 0, 0, 0, 120, 0, 0, 0, 0, 0, 0, 0, 0, 0]; // 10 inches along world BVH +x
  const a = read(bvhToAnim(figure([f0, f1, f2])));
  const hip = joint(a, "mPelvis");
  assert.ok(nearQ(hip.rot[0].q, [0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)]), "30° yaw about SL z, not 120°");
  assert.ok(hip.pos[0].v.every((v) => near(v, 0)), "no offset at the start");
  // turned 90° about y, the figure faces world +x: a step along world +x is forward, SL +x
  assert.ok(hip.pos.at(-1).v.every((v, i) => near(v, [0.254, 0, 0][i])), String(hip.pos.at(-1).v));
});

test("bvh: a two-frame pose is one key per joint; frames a blend gives back are dropped", () => {
  const pose = [0, 40, 0, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0];
  const r = bvhToAnim(figure([still, pose]), { loop: true });
  assert.deepEqual(r.joints, ["mTorso"]);
  assert.equal(r.keys, 1);
  assert.ok(r.duration > 0);
  assert.equal(r.loopOut, r.duration);

  // a steady turn over 31 frames: two keys are enough; reduce: false keeps all 30 played frames
  const frames = [still, ...Array.from({ length: 30 }, (_, i) => [0, 40, 0, 0, 0, 0, i * 2, 0, 0, 0, 0, 0, 0, 0, 0])];
  assert.equal(joint(read(bvhToAnim(figure(frames))), "mTorso").rot.length, 2);
  assert.equal(joint(read(bvhToAnim(figure(frames), { reduce: false })), "mTorso").rot.length, 30);
  // a wave keeps its turning points
  const wave = [still, ...Array.from({ length: 60 }, (_, i) => [0, 40, 0, 0, 0, 0, 40 * Math.sin(i / 5), 0, 0, 0, 0, 0, 0, 0, 0])];
  const keys = joint(read(bvhToAnim(figure(wave))), "mTorso").rot.length;
  assert.ok(keys > 5 && keys < 60, String(keys));
});

test("bvh: settings, inches and metres, and the hip kept within 5 m", () => {
  const frames = [still, [0, 40, 100, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0], [0, 40, 300, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0]];
  const r = bvhToAnim(figure(frames, { frameTime: 1 }), { priority: 5, loop: true, loopIn: 0.5, easeIn: 0.1, easeOut: 0.2, handPose: 3 });
  const a = read(r);
  assert.equal(a.priority, 5);
  assert.ok(a.joints.every((j) => j.priority === 5));
  assert.equal(a.loop, true);
  assert.ok(near(a.loopIn, 0.5) && near(a.loopOut, 1));
  assert.ok(near(a.easeIn, 0.1) && near(a.easeOut, 0.2));
  assert.equal(a.handPose, 3);
  assert.equal(r.handPose, "fist");
  // 300 inches = 7.62 m: clamped at 5 m, with a warning
  const far = bvhToAnim(figure(frames, { frameTime: 1 }));
  assert.match(String(far.warning), /stops it at 5 m/);
  assert.ok(near(joint(read(far), "mPelvis").pos.at(-1).v[0], 5));
  // the same file in centimetres
  const cm = bvhToAnim(figure(frames, { frameTime: 1 }), { scale: 0.01 });
  assert.ok(near(joint(read(cm), "mPelvis").pos.at(-1).v[0], 3));
  // a one-shot animation's eases fit in it: 3 frames at 0.25 s play for 0.25 s
  const short = bvhToAnim(figure(frames, { frameTime: 0.25 }), { easeIn: 1, easeOut: 1 });
  assert.equal(short.duration, 0.25);
  assert.ok(near(short.easeIn + short.easeOut, 0.25, 1e-3));
});

test("bvh: what Second Life refuses is refused with the reason", () => {
  const err = (text, re) => assert.throws(() => bvhToAnim(text), (e) => e instanceof AnimError && re.test(e.message));
  err("hello", /not a BVH file/);
  err(bvh({ joints: [{ name: "Hips", channels: ROOT6 }], frames: [still.slice(0, 6), still.slice(0, 6)] }), /root joint is "Hips"; Second Life wants the hip/);
  err(figure([still, still.slice(0, 10)]), /says 2 frames of 15 values but has 1 whole frames/);
  err(figure([still, still]), /No joint moves after the first frame/);
  err(figure([still, [0, 40, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0], still], { frameTime: 31 }), /frame time is 31/);
  const long = Array.from({ length: 1900 }, (_, i) => [0, 40, 0, 0, 0, 0, i % 7, 0, 0, 0, 0, 0, 0, 0, 0]);
  err(figure(long), /is 63\.\d+ seconds long .* at most 60/);
  err(bvh({ joints: [{ name: "hip", channels: ROOT6 }, { name: "chest", parent: "hip", channels: ZXY }, { name: "mChest", parent: "chest", channels: ZXY }], frames: [Array(12).fill(0), Array(12).fill(1)] }), /both animate mChest/);
  err(figure([still, still]).replace("Zrotation Xrotation Yrotation\n    JOINT", "Zrotation Xrotation Wobble\n    JOINT"), /channel "Wobble"/);
});

test("bvh: joints the skeleton does not know are left out and listed; with the skeleton, Bento bones and aliases count", () => {
  const text = bvh({
    joints: [{ name: "hip", channels: ROOT6 }, { name: "Spine_Extra", parent: "hip", channels: ZXY }, { name: "avatar_mNeck", parent: "Spine_Extra", channels: ZXY }, { name: "mFaceJaw", parent: "avatar_mNeck", channels: ZXY }],
    frames: [Array(15).fill(0), [0, 0, 0, 0, 0, 0, 5, 0, 0, 5, 0, 0, 5, 0, 0]],
  });
  const r = bvhToAnim(text);
  assert.deepEqual(r.left, ["Spine_Extra"]);
  assert.deepEqual(r.joints, ["mNeck", "mFaceJaw"]);
  // with a skeleton: only its bones and aliases
  const skeleton = { bones: new Map([["mRoot", {}], ["mPelvis", {}], ["mNeck", {}], ["PELVIS", { volume: true }]]), aliases: new Map([["hip", "mPelvis"], ["avatar_mNeck", "mNeck"]]) };
  const named = jointNames(skeleton);
  assert.equal(named("hip"), "mPelvis");
  assert.equal(named("mFaceJaw"), null, "not in this skeleton");
  assert.equal(named("PELVIS"), null, "collision volumes are not animated");
  assert.equal(named("mRoot"), null);
  assert.deepEqual(bvhToAnim(text, {}, skeleton).left, ["Spine_Extra", "mFaceJaw"]);
});

const skeletonFile = new URL("../server/data/character/avatar_skeleton.xml", import.meta.url);
test("bvh: the avatar skeleton's own aliases", { skip: !fs.existsSync(skeletonFile) }, () => {
  const sk = parseSkeleton(fs.readFileSync(skeletonFile, "utf8"));
  const named = jointNames(sk);
  for (const [alias, bone] of Object.entries({ hip: "mPelvis", abdomen: "mTorso", lShldr: "mShoulderLeft", rFoot: "mAnkleRight", figureHair: "mSkull", mFaceJaw: "mFaceJaw", mWing1Left: "mWing1Left", avatar_mChest: "mChest" })) assert.equal(named(alias), bone, alias);
  assert.equal(named("BELLY"), null);
});

test("anim: an .anim is read through and checked; settings given replace its own", () => {
  const made = bvhToAnim(figure([still, [0, 40, 3, 0, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0], [0, 40, 6, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0]]), { priority: 2, loop: true });
  const kept = checkAnim(made.anim);
  assert.equal(kept.format, "anim");
  assert.equal(kept.anim, made.anim, "sent as it is");
  assert.deepEqual(kept.joints, ["mPelvis", "mTorso"]);
  assert.equal(kept.priority, 2);
  assert.equal(kept.loop, true);

  const changed = checkAnim(made.anim, { priority: 4, loop: false, handPose: 11, easeOut: 0 });
  assert.equal(changed.changed, true);
  const a = parseAnim(changed.anim);
  assert.equal(a.priority, 4);
  assert.ok(a.joints.every((j) => j.priority === 4), "a new priority is every joint's");
  assert.equal(a.loop, false);
  assert.equal(a.handPose, 11);
  assert.equal(a.easeOut, 0);
  assert.deepEqual(a.joints.map((j) => [j.rot.length, j.pos.length]), parseAnim(made.anim).joints.map((j) => [j.rot.length, j.pos.length]), "keys kept");
  assert.equal(readAnim(changed.anim).constraints.count, 0);
});

test("anim: what Second Life refuses is refused with the reason", () => {
  const good = bvhToAnim(figure([still, [0, 40, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0]])).anim;
  const err = (bytes, re, sk) => assert.throws(() => checkAnim(bytes, {}, sk), (e) => e instanceof AnimError && re.test(e.message));
  err(Uint8Array.from([0, 0, 1, 0, 0, 0, 0, 0]), /old format \(version 0\.1\)/);
  err(Uint8Array.from([7, 0, 0, 0]), /not an \.anim file \(version 7\.0/);
  err(good.slice(0, good.length - 12), /ends early/);
  const loud = good.slice();
  new DataView(loud.buffer).setInt32(4, 9, true);
  err(loud, /priority is 9; it is 0\.\.6/);
  const long = good.slice();
  new DataView(long.buffer).setFloat32(8, 61, true);
  err(long, /61 seconds long/);
  err(good, /joints the avatar skeleton does not have: mTorso/, { bones: new Map([["mPelvis", {}]]), aliases: new Map() });
});

test("toAnimation tells BVH from .anim by the contents", () => {
  const text = figure([still, [0, 40, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0]]);
  const b = new TextEncoder().encode("﻿  " + text);
  assert.equal(isBvh(b), true);
  const r = toAnimation(b);
  assert.equal(r.format, "bvh");
  assert.equal(isBvh(r.anim), false);
  assert.equal(toAnimation(r.anim).format, "anim");
  assert.equal(parseBvh(text).joints.length, 4);
});
