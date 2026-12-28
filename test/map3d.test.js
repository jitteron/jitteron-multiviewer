// The 3D map's relief guessed from map tiles, and the relay's map tile route.
import test from "node:test";
import assert from "node:assert/strict";
import { estimateHeights, applyTerrain, slopeShade, tileLevel, isWater } from "../client/src/ui/map-relief.js";
import { Heightmap } from "../client/src/world/terrain.js";
import { isMapTileUrl, proxyMapTile } from "../server/maptile.js";

test("water lies flat and land rises", () => {
  const n = 5, px = new Uint8ClampedArray(n * n * 4);
  // north half water, south half green land
  for (let row = 0; row < n; row++) for (let i = 0; i < n; i++) px.set(row < 2 ? [30, 75, 100, 255] : [90, 140, 60, 255], (row * n + i) * 4);
  assert.ok(isWater(30, 75, 100) && !isWater(90, 140, 60));
  const h = estimateHeights(px, n);
  assert.equal(h[(n - 1) * n + 2], 0); // the north row is the last one out
  assert.ok(h[2] > 5 && h[2] < 30);
  assert.equal(estimateHeights(px, n, 4)[2], h[2] * 4);
});

test("real terrain replaces the guess where it has arrived", () => {
  const n = 5, h = new Float32Array(n * n).fill(7);
  const hm = new Heightmap(256);
  assert.equal(applyTerrain(h, hm, 20, n), false);
  hm.h.fill(50);
  hm.received.fill(1);
  hm.h[0] = 5; // under water
  assert.equal(applyTerrain(h, hm, 20, n), true);
  assert.equal(h[0], 0);
  assert.equal(h[n * n - 1], 30);
  const shade = slopeShade(h, n, 64);
  assert.equal(shade[0], 1);
  assert.ok(shade.every((v) => v >= 0.6 && v <= 1.3));
});

test("the tile level follows the width of the view", () => {
  assert.equal(tileLevel(500), 1);
  assert.equal(tileLevel(2560), 1);
  assert.equal(tileLevel(5000), 2);
  assert.equal(tileLevel(1e9), 8);
});

function fakeRes() {
  return { headersSent: false, status: 0, headers: null, body: null, writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; }, end(b) { this.body = b; } };
}

test("the relay passes on map tiles and nothing else", async () => {
  assert.ok(isMapTileUrl("https://maps.example.com/map-1-1000-1000-objects.jpg"));
  for (const bad of ["https://maps.example.com/secret.txt", "file:///map-1-1-1-objects.jpg", "https://maps.example.com/map-1-1-1-objects.jpg?x=1", "nonsense"]) assert.equal(isMapTileUrl(bad), false);

  let asked = 0;
  const fetchFn = async () => (asked++, new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }));
  const at = (u) => new URL(`http://relay/api/maptile?url=${encodeURIComponent(u)}`);
  let res = fakeRes();
  await proxyMapTile({}, res, at("https://maps.example.com/etc/passwd"), { fetchFn });
  assert.equal(res.status, 400);
  assert.equal(asked, 0);
  res = fakeRes();
  await proxyMapTile({}, res, at("https://maps.example.com/map-1-1000-1000-objects.jpg"), { fetchFn });
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Type"], "image/jpeg");
  assert.equal(res.body.length, 3);
  res = fakeRes();
  await proxyMapTile({}, res, at("https://maps.example.com/map-1-1000-1000-objects.jpg"), { fetchFn: async () => new Response("<html>", { headers: { "content-type": "text/html" } }) });
  assert.equal(res.status, 415);
  res = fakeRes();
  await proxyMapTile({}, res, at("https://maps.example.com/map-1-1000-1000-objects.jpg"), { fetchFn: async () => new Response("", { status: 403 }) });
  assert.equal(res.status, 404);
});
