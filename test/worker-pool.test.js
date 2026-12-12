import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkerPool } from "../client/src/render/assets.js";

// A stand-in for a decoder worker: `behave(msg, worker)` decides what happens to each job.
function fakeWorkers(behave) {
  const made = [];
  const make = () => {
    const w = {
      terminated: false,
      postMessage(msg) {
        behave(msg, w);
      },
      terminate() {
        w.terminated = true;
      },
    };
    made.push(w);
    return w;
  };
  return { made, make };
}
const answer = (w, msg) => setTimeout(() => !w.terminated && w.onmessage({ data: { id: msg.id, ok: true, result: msg.n } }));
const quiet = () => {
  const e = console.error;
  console.error = () => {};
  return () => (console.error = e);
};

test("decoder pool: jobs resolve and are answered in turn", async () => {
  const { make } = fakeWorkers((msg, w) => answer(w, msg));
  const pool = new WorkerPool(2, make);
  const r = await Promise.all([1, 2, 3, 4, 5].map((n) => pool.run({ kind: "texture", n })));
  assert.deepEqual(r, [1, 2, 3, 4, 5]);
  clearInterval(pool.watchdog);
});

test("decoder pool: a worker that errors fails its jobs and is replaced", async () => {
  const restore = quiet();
  let crashed = false;
  const { made, make } = fakeWorkers((msg, w) => {
    if (!crashed) {
      crashed = true;
      setTimeout(() => w.onerror({ message: "out of memory" }));
    } else answer(w, msg);
  });
  const pool = new WorkerPool(1, make);
  await assert.rejects(pool.run({ kind: "mesh", n: 1 }), /out of memory/);
  assert.equal(await pool.run({ kind: "mesh", n: 2 }), 2, "the replacement worker decodes");
  assert.equal(made.length, 2);
  assert.ok(made[0].terminated);
  clearInterval(pool.watchdog);
  restore();
});

test("decoder pool: a worker that never answers is timed out", async () => {
  const restore = quiet();
  let first = true;
  const { make } = fakeWorkers((msg, w) => {
    if (first) first = false; // swallow the first job
    else answer(w, msg);
  });
  const pool = new WorkerPool(1, make);
  const stuck = pool.run({ kind: "texture", n: 1 });
  for (const e of pool.jobs.values()) e.started -= 10 * 60_000;
  pool.checkStalled();
  await assert.rejects(stuck, /stopped answering/);
  assert.equal(await pool.run({ kind: "texture", n: 2 }), 2);
  clearInterval(pool.watchdog);
  restore();
});

test("decoder pool: gives up when workers cannot start, failing every job", async () => {
  const restore = quiet();
  const pool = new WorkerPool(2, () => {
    throw new Error("module workers are not supported");
  });
  const jobs = [1, 2, 3].map((n) => pool.run({ kind: "texture", n }));
  for (const j of jobs) await assert.rejects(j, /module workers are not supported/);
  assert.ok(pool.broken, "the pool gave up");
  await assert.rejects(pool.run({ kind: "mesh", n: 4 }), /unavailable in this browser/);
  restore();
});

test("textures decode smaller with distance; bakes and sculpt maps stay full size", async () => {
  const { AssetManager } = await import("../client/src/render/assets.js");
  const size = (e, max = 1024) => AssetManager.prototype.sizeFor.call({ maxTextureSize: max }, { priority: 100, ...e });
  assert.equal(size({ priority: 5 }), 1024, "near");
  assert.equal(size({ priority: 40 }), 512, "middle distance");
  assert.equal(size({ priority: 200 }), 256, "far");
  assert.equal(size({ priority: 200 }, 512), 128, "phones (512) never go below 128");
  assert.equal(size({ priority: 200, url: "https://bake" }), 1024, "bakes");
  assert.equal(size({ priority: 200, keepPixels: true }), 1024, "sculpt maps");
});

test("decoder pool: geometry first, then nearest first, in arrival order for ties", async () => {
  const order = [];
  const held = [];
  const { make } = fakeWorkers((msg, w) => {
    order.push(msg.n);
    held.push(() => answer(w, msg));
  });
  const pool = new WorkerPool(1, make);
  const jobs = [
    pool.run({ kind: "texture", n: "busy1" }, [], 1),
    pool.run({ kind: "texture", n: "busy2" }, [], 1), // the worker takes two at once
    pool.run({ kind: "texture", n: "far" }, [], 300),
    pool.run({ kind: "texture", n: "near" }, [], 5),
    pool.run({ kind: "mesh-parts", n: "mesh-far" }, [], 200),
    pool.run({ kind: "texture", n: "near2" }, [], 5),
    pool.run({ kind: "mesh-parts", n: "mesh-near" }, [], 3),
  ];
  while (order.length < jobs.length) {
    await new Promise((r) => setTimeout(r, 1));
    held.splice(0).forEach((f) => f());
  }
  await Promise.all(jobs);
  assert.deepEqual(order, ["busy1", "busy2", "mesh-near", "mesh-far", "near", "near2", "far"]);
  clearInterval(pool.watchdog);
});
