// The relay's asset routes: the shared /asset route (cacheable by browsers and
// a CDN, no token, only known asset servers) and the per-session /api/asset.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ID = "0123abcd-0123-4567-89ab-0123456789ab";
const ASSET = Buffer.alloc(5000, 0).map((_, i) => i & 0xff);

// A grid asset server answering "/?texture_id=<id>" with Range support.
let upstreamHits = 0;
const upstream = http.createServer((req, res) => {
  upstreamHits++;
  const u = new URL(req.url, "http://x");
  if (u.searchParams.get("texture_id") !== ID) return res.writeHead(404).end();
  const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
  if (!m) return res.writeHead(200, { "Content-Length": ASSET.length }).end(ASSET);
  const a = Number(m[1]), b = Math.min(Number(m[2]), ASSET.length - 1);
  res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/${ASSET.length}`, "Content-Length": b - a + 1 }).end(ASSET.subarray(a, b + 1));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${upstream.address().port}`;

const cache = fs.mkdtempSync(path.join(os.tmpdir(), "jitteron-asset-"));
const port = 20000 + Math.floor(Math.random() * 20000);
const relay = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", ASSET_CACHE_DIR: cache, ASSET_ORIGINS: ORIGIN, ALLOW_PRIVATE_NETWORKS: "true" },
  stdio: "ignore",
});
after(() => {
  relay.kill();
  upstream.close();
  fs.rmSync(cache, { recursive: true, force: true });
});
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 200; i++) {
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 50));
}

test("shared asset route: no token, cacheable for a year, tells the asset size", async () => {
  const url = `${BASE}/asset/texture_id/${ID}.bin?src=${encodeURIComponent(ORIGIN)}&range=0-99`;
  const r = await fetch(url);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(r.headers.get("x-asset-size"), String(ASSET.length));
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array(ASSET.subarray(0, 100)));
  // again: from the relay's disk cache, size still known
  const hits = upstreamHits;
  const again = await fetch(url);
  assert.equal(again.headers.get("x-asset-size"), String(ASSET.length));
  assert.equal((await again.arrayBuffer()).byteLength, 100);
  assert.equal(upstreamHits, hits);
});

test("shared asset route: only known asset servers, unless a logged-in viewer uses one", async () => {
  const r = await fetch(`${BASE}/asset/texture_id/${ID}.bin?src=${encodeURIComponent("http://example.invalid")}`);
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("cache-control"), "no-store");
  // only origins: no paths, no bakes
  assert.equal((await fetch(`${BASE}/asset/texture_id/${ID}.bin?src=${encodeURIComponent(ORIGIN + "/CAPS/x/")}`)).status, 400);
  assert.equal((await fetch(`${BASE}/asset/bake/${ID}.bin?src=${encodeURIComponent(ORIGIN)}`)).status, 400);
});

test("per-session asset route still needs a session", async () => {
  const r = await fetch(`${BASE}/api/asset?${new URLSearchParams({ cap: ORIGIN + "/CAPS/abc/", param: "texture_id", id: ID })}`);
  assert.equal(r.status, 401);
});

test("a range of an asset cached whole comes from that file", async () => {
  const q = (range) => `${BASE}/asset/texture_id/${ID}.bin?src=${encodeURIComponent(ORIGIN)}${range ? `&range=${range}` : ""}`;
  assert.equal((await (await fetch(q())).arrayBuffer()).byteLength, ASSET.length);
  const hits = upstreamHits;
  const r = await fetch(q("1000-1999"));
  assert.equal(r.headers.get("x-asset-size"), String(ASSET.length));
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array(ASSET.subarray(1000, 2000)));
  assert.equal(upstreamHits, hits);
});
