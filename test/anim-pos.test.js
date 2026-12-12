import { test } from "node:test";
import assert from "node:assert/strict";
import { animJointPosition } from "../client/src/avatar/rig.js";

const near = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-9);

test("animation positions replace the joint's rest position (Bento face poses key the defaults)", () => {
  // Lelutka's base face pose keys mFaceTongueBase at its default position:
  // the tongue must stay where it is, not move twice as far forward
  const v = animJointPosition("mFaceTongueBase", [0.039, 0, 0.005], { x: 0.0422, y: 0, z: 0.0049 }, null);
  assert.ok(near(v, [0.039, 0, 0.005]), String(v));
});

test("the parent's joint scale applies to animated positions", () => {
  const v = animJointPosition("mFaceTongueTip", [0.02, 0, 0.01], { x: 0, y: 0, z: 0 }, { x: 1.5, y: 1, z: 2 });
  assert.ok(near(v, [0.03, 0, 0.02]), String(v));
});

test("pelvis keys are offsets from where it stands", () => {
  const v = animJointPosition("mPelvis", [0, 0, -0.05], { x: 0, y: 0, z: 1.067 }, null);
  assert.ok(near(v, [0, 0, 1.017]), String(v));
});
