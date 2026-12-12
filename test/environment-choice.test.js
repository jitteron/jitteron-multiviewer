import { test } from "node:test";
import assert from "node:assert/strict";
import { EnvironmentController, fixedSunDirection } from "../client/src/world/environment.js";

test("environment: without a day cycle a fixed time of day still places the sun", async () => {
  const suns = [];
  const env = new EnvironmentController({
    getEnvironment: async () => ({}),
    fetchSettings: async () => { throw new Error("no ViewerAsset capability"); },
    apply: () => assert.fail("no sky to draw"),
    applySun: (d) => suns.push(d),
  });
  assert.equal(await env.loadRegion({ ExtEnvironment: "x" }), false, "reports that nothing loaded, so the caller retries");
  env.setChoice("midday");
  assert.ok(suns.at(-1)[2] > 0.99, "midday: sun overhead");
  env.setChoice("midnight");
  assert.ok(suns.at(-1)[2] < -0.99, "midnight: sun below");
  const n = suns.length;
  env.setChoice("shared");
  assert.equal(suns.length, n, "shared leaves the simulator's sun alone");
});

test("environment: sunrise is on the horizon in the east", () => {
  const [x, , z] = fixedSunDirection(0.25);
  assert.ok(x > 0.99 && Math.abs(z) < 1e-9);
});
