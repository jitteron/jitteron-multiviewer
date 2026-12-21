// Asset URLs that cache across sessions, how much of a texture is fetched, and
// the download order following the camera.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

globalThis.navigator ??= { hardwareConcurrency: 4 };
globalThis.Worker ??= class {
  postMessage() {}
  terminate() {}
};
globalThis.performance ??= { now: () => Date.now() };
const { CapsClient, bareOrigin } = await import("../client/src/net/caps.js");
const { AssetManager, textureBytesFor } = await import("../client/src/render/assets.js");

test("asset URLs hold no token; asset-server caps use the shared route", () => {
  assert.equal(bareOrigin("http://asset-cdn.glb.agni.lindenlab.com"), "http://asset-cdn.glb.agni.lindenlab.com");
  assert.equal(bareOrigin("http://asset-cdn.glb.agni.lindenlab.com/"), "http://asset-cdn.glb.agni.lindenlab.com");
  assert.equal(bareOrigin("http://sim.example:9000/CAPS/abc/"), null);
  assert.equal(bareOrigin("https://x.example/?a=1"), null);
  const caps = Object.create(CapsClient.prototype);
  caps.token = "secret";
  const id = "0123abcd-0123-4567-89ab-0123456789ab";
  const shared = caps.assetUrl("http://asset-cdn.glb.agni.lindenlab.com", "texture_id", id, "0-32767");
  assert.equal(shared, `/asset/texture_id/${id}.bin?src=http%3A%2F%2Fasset-cdn.glb.agni.lindenlab.com&range=0-32767`);
  const own = caps.assetUrl("http://sim.example:9000/CAPS/abc/", "texture_id", id);
  assert.ok(own.startsWith("/api/asset?"));
  assert.ok(caps.assetUrl("https://bake.example/", "bake", id).startsWith("/api/asset?"), "bakes never use the shared route");
  for (const u of [shared, own]) assert.ok(!u.includes("secret"));
});

test("texture bytes: a fraction of the file by drawn size; alpha textures whole", () => {
  const rgb = { w: 1024, h: 1024, comps: 3 };
  assert.equal(textureBytesFor(400000, rgb, 1024), 262144, "at most 256 KB");
  assert.equal(textureBytesFor(200000, rgb, 1024), 200000);
  assert.equal(textureBytesFor(400000, rgb, 512), 200000);
  assert.equal(textureBytesFor(400000, rgb, 256), 50000);
  assert.equal(textureBytesFor(400000, rgb, 128), 32768, "never less than the first request");
  assert.equal(textureBytesFor(400000, { ...rgb, w: 2048, h: 2048 }, 1024), 200000);
  assert.equal(textureBytesFor(400000, { ...rgb, comps: 4 }, 128), 400000);
});

function j2c(total, w, h, comps) {
  const b = new Uint8Array(total);
  b.set([0xff, 0x4f, 0xff, 0x51]);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, w);
  dv.setUint32(12, h);
  dv.setUint16(40, comps);
  return b;
}

function fakeCaps(asset) {
  const calls = [];
  return {
    calls,
    async fetchAsset(cap, param, id, range) {
      calls.push(range || "whole");
      const [a, b] = range ? range.split("-").map(Number) : [0, asset.length - 1];
      const buf = asset.slice(a, Math.min(b, asset.length - 1) + 1);
      buf.total = asset.length;
      return buf;
    },
  };
}

test("texture parts: far needs only the head; closer fetches just the rest", async () => {
  const am = new AssetManager();
  const asset = j2c(200000, 1024, 1024, 3);
  am.caps = fakeCaps(asset);
  am.textureCap = "http://cdn.example";
  const e = { priority: 100 };
  const far = await am.textureBytes("t", e, 256, () => 0);
  assert.deepEqual(am.caps.calls, ["0-32767"]);
  assert.equal(far.bytes.length, 32768);
  assert.ok(far.cut);
  const mid = await am.textureBytes("t", e, 512, () => 0);
  assert.deepEqual(am.caps.calls.slice(1), ["0-32767", "32768-99999"]);
  assert.equal(mid.bytes.length, 100000);
  const near = await am.textureBytes("t", e, 1024, () => 0);
  assert.deepEqual(am.caps.calls.slice(3), ["0-32767", "32768-99999", "100000-199999"]);
  assert.deepEqual(near.bytes, asset);
  assert.equal(near.cut, false);
  // a small texture: the head is all of it
  const small = new AssetManager();
  small.caps = fakeCaps(j2c(9000, 256, 256, 3));
  small.textureCap = "http://cdn.example";
  const s = await small.textureBytes("s", {}, 1024, () => 0);
  assert.deepEqual(small.caps.calls, ["0-32767"]);
  assert.equal(s.bytes.length, 9000);
  assert.equal(s.cut, false);
});

test("download order: nearest in view first, re-ordered when the camera turns", async () => {
  const am = new AssetManager();
  am.fetches.concurrency = 1;
  const order = [];
  let release;
  am.caps = {
    async fetchAsset(cap, param, id) {
      order.push(id);
      if (id === "blocker") await new Promise((r) => (release = r));
      const b = new Uint8Array(1);
      b.total = 1;
      return b;
    },
  };
  const scene = new THREE.Scene();
  const at = (x, y, z) => {
    const n = new THREE.Object3D();
    n.position.set(x, y, z);
    scene.add(n);
    n.updateMatrixWorld();
    return { node: n, radius: 0.5 };
  };
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.lookAt(0, 0, -1); // looking down -z
  am.setView(camera);
  const anchors = { behind: [at(0, 0, 5)], front_far: [at(0, 0, -30)], front_near: [at(0, 0, -10)] };
  const job = (id) => am.download("cap", "texture_id", id, () => am.score(anchors[id], 100));
  const all = [am.download("cap", "texture_id", "blocker", 0)];
  await new Promise((r) => setTimeout(r, 0));
  for (const id of ["behind", "front_far", "front_near"]) all.push(job(id));
  // turn around before anything else starts: what was behind is now in front
  camera.lookAt(0, 0, 1);
  am.setView(camera);
  release();
  await Promise.all(all);
  assert.deepEqual(order, ["blocker", "behind", "front_near", "front_far"]);
});

test("downloads for things beyond the draw distance wait, uncounted, until they come in range", async () => {
  const am = new AssetManager();
  const got = [];
  am.caps = {
    async fetchAsset(cap, param, id) {
      got.push(id);
      const b = new Uint8Array(1);
      b.total = 1;
      return b;
    },
  };
  const scene = new THREE.Scene();
  const node = new THREE.Object3D();
  node.position.set(0, 0, -200);
  scene.add(node);
  node.updateMatrixWorld();
  const anchors = [{ node, radius: 1 }];
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.lookAt(0, 0, -1);
  am.setFar(64);
  am.setView(camera);
  const far = am.download("cap", "texture_id", "far", () => am.score(anchors, 100));
  const near = am.download("cap", "texture_id", "near", () => am.score([{ fixed: 0 }], 100));
  await near;
  assert.deepEqual(got, ["near"]);
  assert.equal(am.pendingCount(), 0, "parked downloads are not loading");
  assert.equal(am.loadingDetail().textures.parked, 1);
  // the camera comes close
  camera.position.set(0, 0, -150);
  am.setView(camera);
  await far;
  assert.deepEqual(got, ["near", "far"]);
  assert.equal(am.loadingDetail().textures.parked, 0);
});

test("a native asset download that never answers fails (and frees its slot)", async (t) => {
  const { NativeCapsClient } = await import("../client/src/net/caps.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const caps = new NativeCapsClient((url, init) => {
    signal = init.signal;
    return new Promise(() => {}); // hangs
  });
  const p = caps.fetchAsset("http://cdn.example/", "texture_id", "t", "0-10");
  t.mock.timers.tick(45_000);
  await assert.rejects(p, /no answer/);
  assert.ok(signal.aborted);
});

test("low detail: textures only from their first range; full detail later fetches just the rest", async () => {
  const am = new AssetManager();
  am.setDetail({ lowRes: true });
  const asset = j2c(2000000, 2048, 2048, 3);
  am.caps = fakeCaps(asset);
  am.textureCap = "http://cdn.example";
  const e = { priority: 5 };
  assert.equal(am.sizeFor(e), 256);
  const low = await am.textureBytes("t", e, am.sizeFor(e), () => 0);
  assert.deepEqual(am.caps.calls, ["0-32767"]);
  assert.equal(low.bytes.length, 32768);
  am.setDetail({ lowRes: false });
  await am.textureBytes("t", e, am.sizeFor(e), () => 0);
  // the head again (from the cache), then only bytes not fetched before
  assert.deepEqual(am.caps.calls.slice(1), ["0-32767", "32768-262143"]);
});

test("no textures: skipped until turned on, then loaded; sculpt maps still load", () => {
  const am = new AssetManager(); // no texture cap: a load attempt ends as "nocap"
  am.setDetail({ textures: false });
  const e = am.texture("0123abcd-0123-4567-89ab-0123456789ab", { onReady() {} });
  assert.equal(e.state, "skipped");
  assert.equal(e.texture, am.placeholder);
  assert.equal(e.listeners.size, 1, "waits for textures to be turned on");
  // sculpt maps are geometry
  assert.equal(am.texture("1123abcd-0123-4567-89ab-0123456789ab", { keepPixels: true }).state, "nocap");
  am.setDetail({ textures: true });
  assert.equal(e.state, "nocap");
});

test("low detail meshes: a low LOD block, then only the high LOD block on upgrade", async () => {
  const { toBinary } = await import("../client/src/net/llsd.js");
  const header = toBinary({ high_lod: { offset: 0, size: 100 }, medium_lod: { offset: 100, size: 50 }, low_lod: { offset: 150, size: 20 } });
  const asset = new Uint8Array(header.length + 170);
  asset.set(header);
  const am = new AssetManager();
  am.caps = fakeCaps(asset);
  am.meshCap = "http://cdn.example";
  const lodsRun = [];
  am.pool = { run: async (msg) => (lodsRun.push(msg.lodName), { faces: [{}], skin: null, lod: msg.lodName }) };
  am.setDetail({ lowRes: true });
  const r = await am.mesh("m", 10);
  assert.equal(r.lod, "low_lod");
  const h = header.length;
  assert.deepEqual(am.caps.calls, ["0-4095", `${h + 150}-${h + 169}`]);
  const upgraded = new Promise((res) => (am.onMeshUpgrade = res));
  am.setDetail({ lowRes: false });
  assert.equal(await upgraded, "m");
  assert.equal((await am.mesh("m")).lod, "high_lod");
  assert.deepEqual(am.caps.calls.slice(2), ["0-4095", `${h}-${h + 99}`]);
});

test("textures asked for before the region gives its asset capability count as still loading", async () => {
  const am = new AssetManager(); // no texture cap yet
  assert.equal(am.pendingCount(), 0);
  am.texture("0123abcd-0123-4567-89ab-0123456789ab");
  am.texture("0123abcd-0123-4567-89ab-0123456789ac", { linear: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(am.pendingCount(), 2, "waiting for the capability is not done");
  am.textureCap = "http://sim.example/cap"; // once it is there they are fetched, and queued
  assert.equal(am.pendingCount(), 0);
});
