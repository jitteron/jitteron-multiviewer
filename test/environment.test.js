// Environment: day cycle parsing, sky blending and the shared/fixed time of day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDayCycle, skyAt, sunDirection, dayFraction, EnvironmentController, FIXED_TIMES, DEFAULT_DAY_CYCLE } from "../client/src/world/environment.js";

// A day cycle in the settings asset's own format (LLSD notation with header):
// midnight, sunrise, noon and sunset sky keyframes on track 1, water on track 0.
const S = Math.SQRT1_2;
const sky = (rot, bd) => `{'type':'sky','sun_rotation':[r${rot.join(",r")}],'sunlight_color':[r2,r2,r2,r1],'legacy_haze':{'ambient':[r1,r1,r1],'blue_density':[r${bd.join(",r")}],'blue_horizon':[r0.5,r0.5,r0.6]}}`;
const DAY = `<? llsd/notation ?>
{'frames':{'n':${sky([0, S, 0, S], [0.4, 0.4, 0.4])},'r':${sky([0, 0, 0, 1], [0.3, 0.4, 0.5])},'m':${sky([0, -S, 0, S], [0.2, 0.4, 0.8])},'s':${sky([0, -1, 0, 0], [0.3, 0.3, 0.5])},'w':{'type':'water'}},
'tracks':[[{'key_keyframe':r0,'key_name':'w'}],[{'key_keyframe':r0.5,'key_name':'m'},{'key_keyframe':r0,'key_name':'n'},{'key_keyframe':r0.25,'key_name':'r'},{'key_keyframe':r0.75,'key_name':'s'}],[],[],[]],'type':'daycycle'}`;

const close = (a, b, eps = 1e-6) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test("parses the sky track, sorted by time", () => {
  const day = parseDayCycle(new TextEncoder().encode(DAY));
  assert.deepEqual(day.frames.map((f) => f.t), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(day.frames[2].sky.blueDensity, [0.2, 0.4, 0.8]); // read from legacy_haze
});

test("rejects settings that aren't a day cycle", () => {
  assert.throws(() => parseDayCycle("{'type':'sky'}"), /not a day cycle/);
});

test("sun rotation: up at noon, down at midnight, east at sunrise", () => {
  assert.ok(close(sunDirection([0, -S, 0, S]), [0, 0, 1]));
  assert.ok(close(sunDirection([0, S, 0, S]), [0, 0, -1]));
  assert.ok(close(sunDirection([0, 0, 0, 1]), [1, 0, 0]));
});

test("keyframes are used as they are, and blended in between", () => {
  const day = parseDayCycle(DAY);
  assert.ok(close(skyAt(day, 0.5).sunDir, [0, 0, 1]));
  assert.ok(close(skyAt(day, 0.5).blueDensity, [0.2, 0.4, 0.8]));
  // halfway between sunrise (east, horizon) and noon (up): 45° up
  const mid = skyAt(day, 0.375);
  assert.ok(close(mid.sunDir, [S, 0, S], 1e-4));
  assert.ok(close(mid.blueDensity, [0.25, 0.4, 0.65]));
  // after the last keyframe it blends back toward the first (wraps past midnight)
  assert.ok(skyAt(day, 0.875).sunDir[2] < 0);
});

test("shared day fraction follows the clock, length and offset", () => {
  assert.equal(dayFraction(0, 14400, 0), 0);
  assert.equal(dayFraction(7200 * 1000, 14400, 0), 0.5);
  assert.equal(dayFraction(0, 14400, 3600), 0.25);
  assert.equal(dayFraction(-3600 * 1000, 14400, 0), 0.75);
});

function controller(overrides = {}) {
  const drawn = [];
  const fetched = [];
  const env = new EnvironmentController({
    getEnvironment: async () => ({ success: true, environment: { day_asset: "11111111-1111-1111-1111-111111111111", day_length: 14400, day_offset: 0 } }),
    fetchSettings: async (caps, id) => {
      fetched.push(id);
      return new TextEncoder().encode(DAY);
    },
    apply: (s) => drawn.push(s),
    ...overrides,
  });
  return { env, drawn, fetched };
}

test("shared environment: the region's day cycle at the region's time", async () => {
  const { env, drawn, fetched } = controller();
  await env.loadRegion({ ExtEnvironment: "x", ViewerAsset: "y" });
  assert.ok(env.active);
  assert.deepEqual(fetched, ["11111111-1111-1111-1111-111111111111"]);
  env.update(7200 * 1000); // half a 4-hour day after the epoch: noon
  assert.ok(close(drawn.at(-1).sunDir, [0, 0, 1]));
});

test("fixed choices ignore the clock; unknown ones fall back to shared", async () => {
  const { env, drawn } = controller();
  await env.loadRegion({ ExtEnvironment: "x", ViewerAsset: "y" });
  env.setChoice("midnight");
  env.update(7200 * 1000);
  assert.equal(env.time(), FIXED_TIMES.midnight);
  assert.ok(close(drawn.at(-1).sunDir, [0, 0, -1]));
  env.setChoice("no-such-thing");
  assert.equal(env.choice, "shared");
});

test("no ExtEnvironment, or a failing one: the default day cycle", async () => {
  const a = controller();
  await a.env.loadRegion({ ViewerAsset: "y" });
  assert.deepEqual(a.fetched, [DEFAULT_DAY_CYCLE]);
  const b = controller({ getEnvironment: async () => { throw new Error("cap 404"); } });
  await b.env.loadRegion({ ExtEnvironment: "x", ViewerAsset: "y" });
  assert.deepEqual(b.fetched, [DEFAULT_DAY_CYCLE]);
  assert.ok(b.env.active);
});

test("nothing loadable: stays inactive, so the simulator's sun is kept", async () => {
  const { env, drawn } = controller({ fetchSettings: async () => { throw new Error("HTTP 404"); } });
  await env.loadRegion({ ViewerAsset: "y" });
  assert.equal(env.active, false);
  assert.equal(drawn.length, 0);
});

test("a region's fixed time holds the shared sky; a personal choice still wins", async () => {
  const { env, drawn } = controller({
    getEnvironment: async () => ({ success: true, environment: { day_asset: "11111111-1111-1111-1111-111111111111", day_length: 14400, fixed_time: 0.5 } }),
  });
  await env.loadRegion({ ExtEnvironment: "x", ViewerAsset: "y" });
  env.update(0); // the clock says midnight; the region says noon
  assert.ok(close(drawn.at(-1).sunDir, [0, 0, 1]));
  env.setChoice("midnight");
  assert.equal(env.time(), 0);
});
