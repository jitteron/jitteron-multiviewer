import { test } from "node:test";
import assert from "node:assert/strict";
import { fullAlphaWearable, systemAvatarHidden, HIDE_ALPHA_NAME } from "../client/src/session/system-avatar.js";
import { parseWearable } from "../client/src/session/asset-text.js";
import { IMG_INVISIBLE } from "../client/src/avatar/formats.js";

test("the hide alpha is an alpha wearable with every alpha slot invisible", () => {
  const w = parseWearable(fullAlphaWearable());
  assert.equal(w.name, HIDE_ALPHA_NAME);
  assert.equal(w.type, 13);
  assert.deepEqual([...w.textures.keys()].sort((a, b) => a - b), [21, 22, 23, 24, 25]);
  for (const id of w.textures.values()) assert.equal(id, IMG_INVISIBLE);
});

test("the system avatar counts as hidden when head, upper and lower bakes are invisible", () => {
  const agent = (bakes) => ({ agentId: "me", appearances: new Map(bakes ? [["me", { bakes }]] : []) });
  assert.equal(systemAvatarHidden(agent(null)), false);
  assert.equal(systemAvatarHidden(agent({ head: "a", upper: "b", lower: "c" })), false);
  assert.equal(systemAvatarHidden(agent({ head: IMG_INVISIBLE, upper: IMG_INVISIBLE, lower: "c" })), false);
  assert.equal(systemAvatarHidden(agent({ head: IMG_INVISIBLE, upper: IMG_INVISIBLE, lower: IMG_INVISIBLE })), true);
});
