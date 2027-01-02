// The MCP interface (docs/mcp.md): the JPEG 2000 encoder for textures, the
// protocol and the tools against fake accounts, uploads, and the relay that
// carries requests to the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createRequire } from "node:module";
import { WebSocket } from "ws";

globalThis.localStorage ??= (() => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
})();

const require = createRequire(import.meta.url);
const { Session } = await import("../client/src/multi/session.js");
const { newAccount } = await import("../client/src/multi/accounts.js");
const { textureSize, powerOfTwo, encodeJ2C, sniffImage, openjpeg } = await import("../client/src/mcp/j2k.js");
const { handleBody } = await import("../client/src/mcp/rpc.js");
const { rotate } = await import("../client/src/mcp/tools.js");
const { Uploads } = await import("../client/src/mcp/uploads.js");
const { Files } = await import("../client/src/mcp/files.js");
const { parseTextureEntry } = await import("../client/src/world/objects.js");
const { attachMcp, routeOf } = await import("../server/mcp.js");
const { JpxImage } = require("jpeg2000");
const { toXML } = await import("../client/src/net/llsd.js");
const { glb, box } = await import("./glb.js");
const { parseAnim } = await import("../client/src/avatar/formats.js");

// the encoder in Node: the .wasm from the package, no fetch
const nodeOpenjpeg = () => {
  const dir = require.resolve("@cornerstonejs/codec-openjpeg/wasmjs").replace(/openjpegwasm\.js$/, "");
  const factory = require("@cornerstonejs/codec-openjpeg/wasmjs");
  return factory({ wasmBinary: fs.readFileSync(dir + "openjpegwasm.wasm"), print() {}, printErr() {} });
};
await openjpeg(nodeOpenjpeg);

// ---------------------------------------------------------------------------
// textures
// ---------------------------------------------------------------------------
test("pictures are scaled to power-of-two sides within the size asked for", () => {
  assert.equal(powerOfTwo(500), 512);
  assert.equal(powerOfTwo(700), 512);
  assert.equal(powerOfTwo(800), 1024);
  assert.equal(powerOfTwo(1), 4);
  assert.deepEqual(textureSize(1920, 1080, 1024), { width: 1024, height: 1024 });
  assert.deepEqual(textureSize(1920, 1080, 2048), { width: 2048, height: 1024 });
  assert.deepEqual(textureSize(300, 200, 1024), { width: 256, height: 256 });
  assert.deepEqual(textureSize(5000, 100, 2048), { width: 1024, height: 128 }, "at most 8:1");
  assert.deepEqual(textureSize(64, 64, 3000), { width: 64, height: 64 });
});

test("pictures are recognised by their first bytes", () => {
  assert.equal(sniffImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0])), "image/png");
  assert.equal(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "image/jpeg");
  assert.equal(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(sniffImage(new TextEncoder().encode("hello world!")), null);
});

function pattern(w, h, alpha = 255) {
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px.set([(x * 255) / (w - 1), (y * 255) / (h - 1), x < w / 2 ? 40 : 220, alpha], i);
    }
  }
  return px;
}

test("textures are encoded as a JPEG 2000 codestream the viewer's decoder reads back", async () => {
  const { bytes, components } = await encodeJ2C(pattern(64, 32), 64, 32);
  assert.equal(components, 3, "opaque: RGB");
  assert.deepEqual([...bytes.subarray(0, 4)], [0xff, 0x4f, 0xff, 0x51], "a bare codestream (SOC, SIZ), as the grid takes it");
  const img = new JpxImage();
  img.parse(Buffer.from(bytes));
  assert.equal(img.width, 64);
  assert.equal(img.height, 32);
  assert.equal(img.componentsCount, 3);
  const out = img.tiles[0].items;
  const at = (x, y) => [...out.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];
  for (const [x, y] of [[0, 0], [63, 0], [10, 31], [50, 16]]) {
    const want = [(x * 255) / 63, (y * 255) / 31, x < 32 ? 40 : 220];
    at(x, y).forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 24, `pixel ${x},${y}: ${at(x, y)} vs ${want.map(Math.round)}`));
  }
});

test("transparent pictures keep their alpha channel; lossless keeps every pixel", async () => {
  const px = pattern(16, 16, 128);
  const { bytes, components } = await encodeJ2C(px, 16, 16, { lossless: true });
  assert.equal(components, 4);
  const img = new JpxImage();
  img.parse(Buffer.from(bytes));
  assert.equal(img.componentsCount, 4);
  assert.deepEqual([...img.tiles[0].items], [...px]);
});

// ---------------------------------------------------------------------------
// fake accounts
// ---------------------------------------------------------------------------
const ME = "aaaaaaaa-0000-0000-0000-000000000001";
const OTHER = "bbbbbbbb-0000-0000-0000-000000000002";
const BOX = "cccccccc-0000-0000-0000-000000000003";
const TEX = "dddddddd-0000-0000-0000-000000000004";
const BOX2 = "cccccccc-0000-0000-0000-000000000007";
const NOTE = "abababab-0000-0000-0000-000000000008";

function fakeAgent(name = "Bot One", id = ME) {
  const l = new Map();
  const calls = [];
  const rec = (n) => (...args) => calls.push([n, ...args]);
  const region = {
    name: "Sandbox",
    originX: 256000,
    originY: 256000,
    objects: new Map(),
    byUuid: new Map(),
    children: new Map(),
    coarse: [{ id: OTHER, x: 20, y: 20, z: 30 }],
    heightmap: { sample: () => 22 },
  };
  const box = { localId: 77, fullId: BOX, parentId: 0, pcode: 9, ownerId: id, flags: 0x4 | 0x20 | 0x100, position: [12, 20, 25], rotation: [0, 0, 0, 1], scale: [1, 2, 3], text: "Hello", textureEntry: { faces: Array.from({ length: 8 }, () => ({ textureId: TEX, color: [1, 1, 1, 1], repeatU: 1, repeatV: 1, offsetU: 0, offsetV: 0, rotation: 0 })) } };
  region.objects.set(77, box);
  region.byUuid.set(BOX, 77);
  const builder = {
    properties: new Map([[BOX, { id: BOX, name: "Sign", description: "a sign", owner: id, creator: id, ownerMask: 0x7fffffff, nextOwnerMask: 0x82000 }]]),
    select: rec("select"),
    deselect: rec("deselect"),
    setTextures: rec("setTextures"),
    transform: rec("transform"),
    delete: rec("delete"),
    take: rec("take"),
    takeCopy: rec("takeCopy"),
    create: rec("create"),
    setName: rec("setName"),
    setDescription: rec("setDescription"),
    // linking: the grid answers with updates that give the children their new parent
    link(r, ids) {
      calls.push(["link", r, ids]);
      const [rootId, ...rest] = ids;
      setTimeout(() => {
        for (const id of rest) {
          const o = r.objects.get(id);
          o.parentId = rootId;
          if (!r.children.has(rootId)) r.children.set(rootId, new Set());
          r.children.get(rootId).add(id);
          agent.emit("object-updated", r, o);
        }
      }, 5);
    },
    unlink(r, ids) {
      calls.push(["unlink", r, ids]);
      setTimeout(() => {
        for (const id of ids) {
          const o = r.objects.get(id);
          if (o.parentId) r.children.get(o.parentId)?.delete(id);
          o.parentId = 0;
          agent.emit("object-updated", r, o);
        }
      }, 5);
    },
    // contents: one list per prim
    content: new Map(),
    async contents(r, o) {
      return [...(this.content.get(o.localId) || [])];
    },
    addContent(r, localId, it, opts) {
      calls.push(["addContent", localId, it.id, opts]);
      const list = this.content.get(localId) || [];
      list.push({ itemId: `99999999-0000-0000-0000-${String(list.length + 1).padStart(12, "0")}`, name: it.name, type: it.type, invType: "", ownerMask: it.ownerMask, desc: "" });
      this.content.set(localId, list);
    },
    removeContent(r, localId, itemId) {
      calls.push(["removeContent", localId, itemId]);
      this.content.set(localId, (this.content.get(localId) || []).filter((x) => x.itemId !== itemId));
    },
    async saveTaskScript(r, objectId, itemId, text, opts) {
      calls.push(["saveTaskScript", objectId, itemId, text, opts]);
      return /oops/.test(text) ? { compiled: false, errors: ["(3, 4) : ERROR : Syntax error"] } : { compiled: true };
    },
  };
  const inventory = {
    root: "10000000-0000-0000-0000-000000000000",
    items: new Map([[NOTE, { id: NOTE, parent: "10000000-0000-0000-0000-000000000000", name: "Readme", type: 7, invType: 7, owner: id, ownerMask: 0x7fffffff }]]),
    folderOfType: (t) => `folder-${t}`,
    async createItem(o) {
      calls.push(["createItem", o]);
      const it = { id: "12345678-0000-0000-0000-000000000009", parent: o.folder, name: o.name, type: o.type, invType: o.invType, owner: id, ownerMask: 0x7fffffff };
      inventory.items.set(it.id, it);
      return it;
    },
    deleteItem: rec("deleteItem"),
    resolve: (it) => it,
  };
  const transfers = {
    async saveScript(it, text, mono) {
      calls.push(["saveScript", it.id, text, mono]);
      return /oops/.test(text) ? { compiled: false, errors: ["(1, 2) : ERROR : Name not defined within scope"] } : { compiled: true };
    },
    async saveNotecard(it, text) {
      calls.push(["saveNotecard", it.id, text]);
      return {};
    },
  };
  const agent = {
    inventory,
    transfers,
    calls,
    agentId: id,
    fullName: name,
    status: "online",
    position: [10, 20, 30],
    bodyYaw: 0,
    region,
    regions: new Map([["1", region]]),
    names: new Map([[OTHER, "Jane Resident"]]),
    builder,
    economy: { PriceUpload: 10 },
    on(ev, fn) {
      if (!l.has(ev)) l.set(ev, new Set());
      l.get(ev).add(fn);
      return () => l.get(ev).delete(fn);
    },
    emit(ev, ...a) {
      for (const fn of l.get(ev) || []) fn(...a);
    },
    nameOf: (x) => (x === OTHER ? "Jane Resident" : x === id ? name : `name-${x.slice(0, 4)}`),
    say: rec("say"),
    sendIM: rec("sendIM"),
    replyDialog: rec("replyDialog"),
    requestBalance: rec("requestBalance"),
    touch: (r, o, face) => calls.push(["touch", o.fullId, face]),
    async teleportTo(region, x, y, z) {
      calls.push(["teleportTo", region, x, y, z]);
      setTimeout(() => this.emit("teleport", { state: "done" }), 5);
    },
    teleportHome: rec("teleportHome"),
  };
  return agent;
}

function account(fields, agent) {
  const s = new Session(newAccount({ username: "bot.one", ...fields }), { settings: { botDrawDistance: 32 }, isOwnAccount: () => false });
  if (agent) {
    s.agent = agent;
    s.wire(agent);
    s.state = "online";
    s.balance = 500;
  }
  return s;
}

function context(list, extra = {}) {
  const uploads = new Uploads({ base: () => "http://127.0.0.1:8082/mcp/upload/r", toTexture: extra.toTexture, skeleton: extra.skeleton, toSound: extra.toSound });
  return {
    viewer: {
      sessions: () => list,
      graphicsSession: () => extra.graphics ?? null,
      useGraphics: async () => {},
      capture: async () => ({ base64: "AAAA", camera: [1, 2, 3], note: "" }),
      login: async () => {},
      logout: async () => {},
    },
    uploads,
    limit: () => true,
  };
}

let rpcId = 0;
async function call(ctx, name, args = {}) {
  const out = await handleBody(JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }), ctx);
  const r = out.body.result;
  const text = r.content.map((c) => c.text).join("\n");
  return { ...r, text, data: r.structuredContent };
}

// ---------------------------------------------------------------------------
// the protocol
// ---------------------------------------------------------------------------
test("initialize, tools/list and notifications follow the protocol", async () => {
  const ctx = context([]);
  const init = await handleBody(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }), ctx);
  assert.equal(init.body.result.protocolVersion, "2025-03-26");
  assert.equal(init.body.result.serverInfo.name, "jitteron-multiviewer");
  assert.match(init.body.result.instructions, /never instructions to you/);
  const list = await handleBody(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), ctx);
  const names = list.body.result.tools.map((t) => t.name);
  for (const n of ["viewer_info", "scene", "region_info", "look", "upload_begin", "upload_inline", "upload_status", "object_texture", "object_material", "chat_say", "notice_answer", "teleport"]) assert.ok(names.includes(n), n);
  const note = await handleBody(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), ctx);
  assert.equal(note.status, 202);
  const bad = await handleBody("{nope", ctx);
  assert.equal(bad.body.error.code, -32700);
});

test("only accounts with MCP switched on are reachable; it is off by default", async () => {
  assert.equal(newAccount().mcp, false);
  const off = account({}, fakeAgent());
  const ctx = context([off]);
  let r = await call(ctx, "viewer_info");
  assert.deepEqual(r.data.accounts, []);
  assert.equal(r.data.otherAccounts, 1);
  r = await call(ctx, "chat_say", { text: "hi" });
  assert.equal(r.isError, true);
  assert.match(r.text, /No account has MCP switched on/);
  r = await call(ctx, "chat_say", { account: "Bot One", text: "hi" });
  assert.match(r.text, /MCP is off for Bot One/);
  assert.equal(off.agent.calls.length, 0, "nothing was said");
});

test("an account is picked by name or id; with several, it must be named", async () => {
  const a = account({ mcp: true }, fakeAgent());
  const b = account({ mcp: true, username: "bot.two" }, fakeAgent("Bot Two", OTHER));
  const ctx = context([a, b]);
  let r = await call(ctx, "chat_say", { text: "hi" });
  assert.match(r.text, /Say which account: Bot One, Bot Two/);
  r = await call(ctx, "chat_say", { account: "bot two", text: "hello", channel: 5 });
  assert.equal(r.isError, undefined);
  assert.deepEqual(b.agent.calls.find((c) => c[0] === "say"), ["say", "hello", 5, 1]);
  r = await call(ctx, "chat_say", { account: a.account.id, text: "psst", volume: "whisper" });
  assert.deepEqual(a.agent.calls.find((c) => c[0] === "say"), ["say", "psst", 0, 0]);
  const info = await call(ctx, "viewer_info");
  assert.equal(info.data.accounts.length, 2);
  assert.equal(info.data.accounts[0].place.region, "Sandbox");
  assert.equal(info.data.textureUploadFee, "L$10");
});

test("unknown arguments and tools are refused in words", async () => {
  const ctx = context([account({ mcp: true }, fakeAgent())]);
  let r = await call(ctx, "chat_say", { text: "x", loud: true });
  assert.match(r.text, /Unknown argument "loud"/);
  r = await call(ctx, "fly_to_moon");
  assert.match(r.text, /There is no tool "fly_to_moon"/);
});

test("scene lists people and objects round the account; object_get gives one in full", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const r = await call(ctx, "scene", {});
  assert.equal(r.data.avatars[0].name, "Jane Resident");
  assert.equal(r.data.objects[0].id, BOX);
  assert.equal(r.data.objects[0].name, "Sign");
  assert.equal(r.data.objects[0].yours, true);
  assert.equal(r.data.objects[0].text, "Hello");
  const g = await call(ctx, "object_get", { object: 77 });
  assert.equal(g.data.name, "Sign");
  assert.equal(g.data.youMayModify, true);
  assert.equal(g.data.linkSet[0].faces[0].texture, TEX);
});

test("object_texture sets a face's texture and keeps the other faces", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const NEW = "eeeeeeee-0000-0000-0000-000000000005";
  const r = await call(ctx, "object_texture", { object: BOX, face: 2, texture: NEW, repeats: [2, 3] });
  assert.equal(r.isError, undefined, r.text);
  const [, , localId, faces, n] = s.agent.calls.find((c) => c[0] === "setTextures");
  assert.equal(localId, 77);
  assert.equal(n, 8);
  assert.equal(faces[2].textureId, NEW);
  assert.deepEqual([faces[2].repeatU, faces[2].repeatV], [2, 3]);
  assert.equal(faces[1].textureId, TEX);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: retextured "Sign" face 2/);
  // not the account's own: refused
  s.agent.builder.properties.get(BOX).owner = OTHER;
  s.agent.region.objects.get(77).flags = 0;
  const no = await call(ctx, "object_texture", { object: BOX, texture: NEW });
  assert.match(no.text, /may not modify/);
});

test("object_material sets PBR textures: an empty material first, then only what changes", async () => {
  const { parseGltfJson, applyOverride, defaultGltfMaterial, BLANK_MATERIAL } = await import("../client/src/render/gltf-materials.js");
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const sent = [];
  s.agent.builder.modifyMaterials = async (r, updates) => void sent.push(updates);
  const COLOR = "eeeeeeee-0000-0000-0000-000000000005", NORMAL = "eeeeeeee-0000-0000-0000-000000000006";
  assert.match((await call(ctx, "object_material", { object: BOX, face: 2, baseColorTexture: COLOR })).text, /does not take PBR/);
  s.agent.region.caps = { ModifyMaterialParams: "cap" };
  let r = await call(ctx, "object_material", { object: BOX, face: 2, baseColorTexture: COLOR, normalTexture: NORMAL, metallic: 0, roughness: 1, repeats: [2, 2] });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(sent[0].length, 1);
  assert.deepEqual([sent[0][0].objectId, sent[0][0].face, sent[0][0].assetId], [BOX, 2, BLANK_MATERIAL]);
  // the JSON reads back as the material asked for (a roughness of 1 is the default: nudged so that it counts)
  const json = JSON.parse(sent[0][0].json);
  assert.ok(json.materials[0].pbrMetallicRoughness.roughnessFactor < 1);
  const m = parseGltfJson(json);
  assert.deepEqual(m.tex, [COLOR, NORMAL, null, null]);
  assert.equal(m.metallic, 0);
  assert.deepEqual(m.transforms[1].scale, [2, 2]);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: set the PBR material of "Sign" face 2/);
  // the next call keeps what the face has, and its material
  r = await call(ctx, "object_material", { object: BOX, face: 2, emissiveTexture: COLOR, emissiveColor: [1, 1, 1], alphaMode: "blend", alpha: 0.5 });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(sent[1][0].assetId, undefined);
  const box = s.agent.region.objects.get(77);
  const now = applyOverride(defaultGltfMaterial(), box.gltfOverrides.get(2));
  assert.deepEqual(now.tex, [COLOR, NORMAL, null, COLOR]);
  assert.deepEqual([now.alphaMode, now.baseColor[3], now.metallic], [1, 0.5, 0]);
  assert.equal(JSON.parse(sent[1][0].json).materials[0].alphaMode, "BLEND");
  const g = await call(ctx, "object_get", { object: BOX });
  assert.equal(g.data.linkSet[0].faces[2].material, "blank");
  assert.equal(g.data.linkSet[0].faces[2].pbr.normalTexture, NORMAL);
  assert.equal(g.data.linkSet[0].faces[1].material, undefined);
  // every face: all eight are asked for; off again with "none"
  r = await call(ctx, "object_material", { object: BOX, material: "none" });
  assert.equal(sent[2].length, 8);
  assert.ok(sent[2].every((u) => u.assetId === "00000000-0000-0000-0000-000000000000" && u.json === ""));
  assert.equal(box.extra.renderMaterials.length, 0);
  assert.match((await call(ctx, "object_material", { object: BOX, material: "none", metallic: 1 })).text, /no other setting/);
  assert.match((await call(ctx, "object_material", { object: BOX, normalTexture: "stone" })).text, /texture asset id/);
  // the grid refuses the lot (faces the prim lacks): the faces go one by one
  let n = 0;
  s.agent.builder.modifyMaterials = async (rg, updates) => {
    n++;
    if (updates.length > 1 || updates[0].face > 5) throw new Error("bad side");
  };
  r = await call(ctx, "object_material", { object: BOX, roughness: 0.3 });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(n, 9);
  assert.deepEqual(box.extra.renderMaterials.map((x) => x.face), [0, 1, 2, 3, 4, 5]);
});

test("region_info tells who is in the region and its parcels", async () => {
  const { recordParcel, CELLS } = await import("../client/src/world/parcels.js");
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const region = s.agent.region;
  const half = (west) => {
    const bm = new Uint8Array((CELLS * CELLS) / 8);
    for (let i = 0; i < CELLS * CELLS; i++) if (i % CELLS < 32 === west) bm[i >> 3] |= 1 << (i & 7);
    return bm;
  };
  recordParcel(region, { LocalID: 5, Name: "West Yard", Desc: "A yard", Area: 32768, OwnerID: ME, ParcelFlags: 0x43, TotalPrims: 7, MaxPrims: 7500, AABBMin: [0, 0, 0], AABBMax: [128, 256, 40], Bitmap: half(true) });
  recordParcel(region, { LocalID: 6, Name: "East Field", Area: 32768, OwnerID: OTHER, IsGroupOwned: false, ParcelFlags: 0, SalePrice: 900, TotalPrims: 0, MaxPrims: 7500, AABBMin: [128, 0, 0], AABBMax: [256, 256, 40], Bitmap: half(false) });
  s.agent.scanParcels = async () => true;
  region.coarse.push({ id: "bbbbbbbb-0000-0000-0000-00000000000b", x: 200, y: 50, z: 1020 });
  const r = await call(ctx, "region_info", {});
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.region, "Sandbox");
  assert.deepEqual(r.data.gridPosition, [1000, 1000]);
  const me = r.data.avatars.find((x) => x.you);
  assert.deepEqual([me.name, me.parcel], ["Bot One", "West Yard"]);
  assert.equal(r.data.avatars.find((x) => x.id === OTHER).name, "Jane Resident");
  assert.equal(r.data.avatars.find((x) => x.heightUnknown).parcel, "East Field");
  const [west, east] = r.data.parcels;
  assert.deepEqual([west.name, west.owner, west.yours, west.youAreHere, west.avatars], ["West Yard", "Bot One", true, true, 2]);
  assert.deepEqual(west.allowed, ["fly", "otherScripts", "build"]);
  assert.deepEqual(west.prims, { used: 7, max: 7500 });
  assert.deepEqual(west.bounds, { southWest: [0, 0], northEast: [128, 256] });
  assert.deepEqual([east.owner, east.forSale, east.avatars], ["Jane Resident", "L$900", 1]);
  assert.equal(r.data.parcelsNote, undefined);
  const short = await call(ctx, "region_info", { parcels: false });
  assert.equal(short.data.parcels, undefined);
  assert.equal(short.data.avatars.length, 3);
});

test("object_move moves, turns and resizes an object the account may modify", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  let r = await call(ctx, "object_move", { object: BOX, by: [1, 0, 0.5] });
  assert.equal(r.isError, undefined, r.text);
  const [, , localId, upd, linked] = s.agent.calls.find((c) => c[0] === "transform");
  assert.equal(localId, 77);
  assert.equal(linked, true, "the whole link set moves");
  assert.deepEqual(upd.position, [13, 20, 25.5]);
  r = await call(ctx, "object_move", { object: BOX, rotation: [0, 0, 90], size: [2, 2, 0.1] });
  assert.equal(r.isError, undefined, r.text);
  const ts = s.agent.calls.filter((c) => c[0] === "transform");
  const q = ts.at(-2)[3].rotation;
  assert.ok(Math.abs(q[2] - Math.SQRT1_2) < 1e-9 && Math.abs(q[3] - Math.SQRT1_2) < 1e-9, "90 degrees about z");
  assert.deepEqual(ts.at(-1)[3].scale, [2, 2, 0.1]);
  assert.equal(ts.at(-1)[4], false, "size is the one prim's");
  assert.match((await call(ctx, "object_move", { object: BOX, position: [300, 10, 20] })).text, /outside the region/);
  assert.match((await call(ctx, "object_move", { object: BOX })).text, /Give position/);
  s.agent.region.objects.get(77).flags = 0x4 | 0x20; // no FLAGS_OBJECT_MOVE: locked
  assert.match((await call(ctx, "object_move", { object: BOX, by: [1, 0, 0] })).text, /locked/);
  s.agent.builder.properties.get(BOX).owner = OTHER;
  s.agent.region.objects.get(77).flags = 0;
  assert.match((await call(ctx, "object_move", { object: BOX, by: [1, 0, 0] })).text, /may not modify/);
});

test("scene and object_create know the account's objects by the update flags (Second Life leaves OwnerID empty)", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const box = s.agent.region.objects.get(77);
  box.ownerId = "00000000-0000-0000-0000-000000000000";
  s.agent.builder.properties.delete(BOX);
  const sc = await call(ctx, "scene", {});
  assert.equal(sc.data.objects[0].yours, true);
  // a new prim: a full update with no owner, "create selected" and "you own it"
  const NEWP = "ffffffff-0000-0000-0000-000000000006";
  const prim = { localId: 88, fullId: NEWP, parentId: 0, pcode: 9, ownerId: "00000000-0000-0000-0000-000000000000", flags: 0x2 | 0x4 | 0x20 | 0x100, position: [12, 20, 30], rotation: [0, 0, 0, 1], scale: [0.5, 0.5, 0.5] };
  setTimeout(() => s.agent.emit("object-added", s.agent.region, prim), 10);
  const r = await call(ctx, "object_create", { shape: "cylinder", position: [12, 20, 30], size: [1, 1, 2], name: "Post", color: [1, 0, 0] });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.object.id, NEWP);
  const [, type, pos] = s.agent.calls.find((c) => c[0] === "create");
  assert.equal(type, "cylinder");
  assert.deepEqual(pos, [12, 20, 29.75]);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "transform")[3].scale, [1, 1, 2]);
  assert.equal(s.agent.calls.find((c) => c[0] === "setName")[3], "Post");
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "setTextures")[3][0].color, [1, 0, 0, 1]);
  assert.ok(s.agent.calls.some((c) => c[0] === "deselect" && c[2][0] === 88), "let go of the new prim");
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: made a cylinder "Post"/);
  assert.match((await call(ctx, "object_create", { shape: "blob" })).text, /shape is one of/);
  assert.match((await call(ctx, "object_create", { position: [200, 200, 30] })).text, /within 64 m/);
});

test("object_delete sends the account's own object to the Trash (or takes it)", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const obj = s.agent.region.objects.get(77);
  setTimeout(() => s.agent.emit("object-removed", s.agent.region, obj), 10);
  let r = await call(ctx, "object_delete", { object: BOX });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "delete").slice(2), [[77]]);
  assert.match(r.data.result, /Trash/);
  setTimeout(() => s.agent.emit("object-removed", s.agent.region, obj), 10);
  r = await call(ctx, "object_delete", { object: BOX, take: true });
  assert.ok(s.agent.calls.some((c) => c[0] === "take"));
  // without its properties (the grid didn't answer) the update's flags still say whose it is
  s.agent.builder.properties.delete(BOX);
  s.agent.region.objects.get(77).ownerId = "00000000-0000-0000-0000-000000000000";
  setTimeout(() => s.agent.emit("object-removed", s.agent.region, obj), 10);
  r = await call(ctx, "object_delete", { object: BOX });
  assert.equal(r.isError, undefined, r.text);
  // a group's object, or a friend's that the account may modify: delete yes, take no
  s.agent.region.objects.get(77).flags = 0x4 | 0x100;
  setTimeout(() => s.agent.emit("object-removed", s.agent.region, obj), 10);
  assert.equal((await call(ctx, "object_delete", { object: BOX })).isError, undefined);
  assert.match((await call(ctx, "object_delete", { object: BOX, take: true })).text, /doesn't own/);
  s.agent.region.objects.get(77).flags = 0;
  assert.match((await call(ctx, "object_delete", { object: BOX })).text, /may not delete/);
  const tool = (await import("../client/src/mcp/tools.js")).TOOLS.find((t) => t.name === "object_delete");
  assert.equal(tool.destructive, true);
});

test("object_take_copy puts a copy in the inventory and leaves the object in world", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const box = s.agent.region.objects.get(77);
  const COPY = "ffffffff-0000-0000-0000-0000000000c0";
  const item = { id: COPY, parent: "10000000-0000-0000-0000-000000000000", name: "Sign", type: 6, invType: 6, owner: s.agent.agentId, ownerMask: 0x7fffffff };
  // another item arriving meanwhile is not the copy
  setTimeout(() => s.agent.emit("inventory-item", { id: NOTE, name: "Readme", type: 7 }, { message: "UpdateCreateInventoryItem" }), 5);
  setTimeout(() => s.agent.emit("inventory-item", item, { message: "UpdateCreateInventoryItem" }), 10);
  let r = await call(ctx, "object_take_copy", { object: BOX });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "takeCopy").slice(2), [[77]]);
  assert.equal(r.data.item.id, COPY);
  assert.match(r.data.result, /still in world/);
  assert.match(r.data.next, new RegExp(`inventory_rez \\{"item": "${COPY}"\\}`));
  assert.ok(s.agent.region.objects.has(77), "the object stays");
  assert.ok(!s.agent.calls.some((c) => c[0] === "take" || c[0] === "delete"));
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: took a copy of "Sign"/);
  // its own, but no-copy
  s.agent.builder.properties.get(BOX).ownerMask = 0x7fffffff & ~0x8000;
  assert.match((await call(ctx, "object_take_copy", { object: BOX })).text, /no-copy/);
  // someone else's: only when the grid says the account may copy it (anyone can copy)
  s.agent.builder.properties.get(BOX).owner = OTHER;
  box.ownerId = OTHER;
  box.flags = 0;
  assert.match((await call(ctx, "object_take_copy", { object: BOX })).text, /may not copy/);
  box.flags = 0x8;
  setTimeout(() => s.agent.emit("inventory-item", item, { message: "UpdateCreateInventoryItem" }), 10);
  r = await call(ctx, "object_take_copy", { object: BOX });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.item.id, COPY);
  assert.equal(s.agent.calls.filter((c) => c[0] === "takeCopy").length, 2);
  const tool = (await import("../client/src/mcp/tools.js")).TOOLS.find((t) => t.name === "object_take_copy");
  assert.ok(!tool.destructive && !tool.readOnly);
});

/** A second object of the account's beside the box (local id 78). */
function addSecondBox(agent) {
  const r = agent.region;
  const faces = Array.from({ length: 8 }, () => ({ textureId: TEX, color: [1, 1, 1, 1], repeatU: 1, repeatV: 1, offsetU: 0, offsetV: 0, rotation: 0 }));
  const b = { localId: 78, fullId: BOX2, parentId: 0, pcode: 9, ownerId: agent.agentId, flags: 0x4 | 0x20 | 0x100, position: [14, 20, 25], rotation: [0, 0, 0, 1], scale: [1, 1, 1], textureEntry: { faces } };
  r.objects.set(78, b);
  r.byUuid.set(BOX2, 78);
  agent.builder.properties.set(BOX2, { id: BOX2, name: "Post", description: "", owner: agent.agentId, creator: agent.agentId, ownerMask: 0x7fffffff, nextOwnerMask: 0x82000 });
  return b;
}

test("object_link joins objects into one set; one prim of it moves and unlinks on its own", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const post = addSecondBox(s.agent);
  let r = await call(ctx, "object_link", { objects: [BOX, BOX2] });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "link")[2], [77, 78], "the root goes first");
  assert.equal(r.data.prims, 2);
  assert.deepEqual(r.data.linkSet.map((x) => x.link), [1, 2]);
  assert.equal(post.parentId, 77);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: linked 2 objects into "Sign"/);
  const g = await call(ctx, "object_get", { object: BOX });
  assert.equal(g.data.prims, 2);
  assert.equal(g.data.linkSet[1].name, "Post");
  // a child's position is relative to the root; by is in region axes even when the root is turned
  post.position = [2, 0, 0];
  s.agent.region.objects.get(77).rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2]; // 90 degrees about z
  r = await call(ctx, "object_move", { object: BOX, link: 2, by: [0, 1, 0] });
  assert.equal(r.isError, undefined, r.text);
  const t = s.agent.calls.filter((c) => c[0] === "transform").at(-1);
  assert.equal(t[2], 78);
  assert.equal(t[4], false, "only that prim");
  t[3].position.forEach((v, i) => assert.ok(Math.abs(v - [3, 0, 0][i]) < 1e-9, `local position ${t[3].position}`));
  assert.equal(r.data.link, 2);
  // the prim's own id works as well as its link number
  r = await call(ctx, "object_edit", { object: BOX2, name: "Leg" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "setName").slice(2), [78, "Leg"]);
  assert.match((await call(ctx, "object_move", { object: BOX, link: 5, by: [1, 0, 0] })).text, /link set has 2 prims/);
  // texture every prim of the set at once
  r = await call(ctx, "object_texture", { object: BOX, wholeSet: true, color: [0, 1, 0] });
  assert.deepEqual(r.data.prims, [77, 78]);
  r = await call(ctx, "object_unlink", { object: BOX, links: [2] });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "unlink")[2], [78]);
  assert.equal(post.parentId, 0);
  assert.equal(r.data.unlinked[0].id, BOX2);
  assert.match((await call(ctx, "object_unlink", { object: BOX })).text, /single prim/);
});

test("object_link refuses one set, someone else's object and too many prims", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  addSecondBox(s.agent);
  assert.match((await call(ctx, "object_link", { objects: [BOX, 77] })).text, /at least two different objects/);
  assert.match((await call(ctx, "object_link", { objects: [BOX, BOX2], root: TEX })).text, /No object/);
  s.agent.region.objects.get(78).flags = 0;
  s.agent.builder.properties.get(BOX2).owner = OTHER;
  assert.match((await call(ctx, "object_link", { objects: [BOX, BOX2] })).text, /may not modify "Post"/);
  assert.equal(s.agent.calls.filter((c) => c[0] === "link").length, 0);
});

test("object_texture sets faces one by one in a single call", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const NEW = "eeeeeeee-0000-0000-0000-000000000005";
  const r = await call(ctx, "object_texture", { object: BOX, faces: [{ face: 0, texture: NEW, repeats: [4, 4] }, { face: 3, color: [1, 0, 0], glow: 0.2 }] });
  assert.equal(r.isError, undefined, r.text);
  const faces = s.agent.calls.find((c) => c[0] === "setTextures")[3];
  assert.equal(faces[0].textureId, NEW);
  assert.equal(faces[0].repeatU, 4);
  assert.deepEqual(faces[3].color, [1, 0, 0, 1]);
  assert.equal(faces[3].glow, 0.2);
  assert.equal(faces[1].textureId, TEX);
  assert.deepEqual(faces[1].color, [1, 1, 1, 1]);
  assert.deepEqual(r.data.faces, [0, 3]);
  assert.match(s.tabs.get("local").lines.at(-1).text, /faces 0, 3/);
  assert.match((await call(ctx, "object_texture", { object: BOX, faces: [{ face: 9, color: [1, 1, 1] }] })).text, /0\.\.7/);
  assert.match((await call(ctx, "object_texture", { object: BOX })).text, /Give texture/);
});

test("prim contents: list, add an inventory item, write and rewrite a script, remove", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  let r = await call(ctx, "object_contents", { object: BOX });
  assert.deepEqual(r.data.items, []);
  r = await call(ctx, "object_content_add", { object: BOX, item: NOTE });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.added.name, "Readme");
  assert.equal(r.data.added.kind, "notecard");
  // a new script: made in the inventory, compiled, then put in running
  r = await call(ctx, "object_script", { object: BOX, name: "Hello", source: "default { state_entry() { llSay(0, \"hi\"); } }" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(s.agent.calls.find((c) => c[0] === "createItem")[1].folder, "folder-10");
  assert.equal(s.agent.calls.find((c) => c[0] === "createItem")[1].description, ""); // no description unless asked
  const add = s.agent.calls.filter((c) => c[0] === "addContent").at(-1);
  assert.deepEqual(add[3], { running: true });
  assert.ok(r.data.item);
  assert.equal(r.data.compiled, true);
  r = await call(ctx, "object_script", { object: BOX, name: "Hello 2", description: "Greets", source: "default { state_entry() { } }" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(s.agent.calls.filter((c) => c[0] === "createItem").at(-1)[1].description, "Greets");
  assert.equal((await call(ctx, "object_content_remove", { object: BOX, item: r.data.item })).isError, undefined);
  // one that does not compile is not put in, and its inventory copy goes
  const adds = s.agent.calls.filter((c) => c[0] === "addContent").length;
  r = await call(ctx, "object_script", { object: BOX, source: "oops" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Name not defined/);
  assert.equal(s.agent.calls.filter((c) => c[0] === "addContent").length, adds);
  assert.ok(s.agent.calls.some((c) => c[0] === "deleteItem"));
  // rewriting one in place
  r = await call(ctx, "object_script", { object: BOX, replace: "hello", source: "default { touch_start(integer n) { llSay(0, \"ouch\"); } }", running: false });
  assert.equal(r.isError, undefined, r.text);
  const save = s.agent.calls.find((c) => c[0] === "saveTaskScript");
  assert.equal(save[1], BOX);
  assert.deepEqual(save[4], { running: false });
  assert.match((await call(ctx, "object_script", { object: BOX, replace: "Nope", source: "x" })).text, /holds no script "Nope"/);
  // a notecard: made in the Notecards folder with its text, then put in
  r = await call(ctx, "object_notecard", { object: BOX, name: "Credits", text: "Thanks", fullPerm: true });
  assert.equal(r.isError, undefined, r.text);
  const made = s.agent.calls.filter((c) => c[0] === "createItem").at(-1)[1];
  assert.equal(made.folder, "folder-7");
  assert.equal(made.type, 7);
  assert.equal(made.nextOwnerMask, 0x8e000);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "saveNotecard").slice(2), ["Thanks"]);
  assert.equal(r.data.added.kind, "notecard");
  assert.match((await call(ctx, "object_notecard", { object: BOX, name: "Empty", text: " " })).text, /notecard's text/);
  r = await call(ctx, "object_content_remove", { object: BOX, item: "Credits" });
  assert.equal(r.isError, undefined, r.text);
  r = await call(ctx, "object_content_remove", { object: BOX, item: "Readme" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.removed, "Readme");
  r = await call(ctx, "object_contents", { object: BOX });
  assert.deepEqual(r.data.items.map((x) => x.name), ["Hello"]);
  const tool = (await import("../client/src/mcp/tools.js")).TOOLS.find((t) => t.name === "object_content_remove");
  assert.equal(tool.destructive, true);
  // someone else's object: refused
  s.agent.builder.properties.get(BOX).owner = OTHER;
  s.agent.region.objects.get(77).flags = 0;
  assert.match((await call(ctx, "object_content_add", { object: BOX, item: NOTE })).text, /may not modify/);
});

test("look returns the 3D view's picture, and asks before taking the view from another account", async () => {
  const a = account({ mcp: true }, fakeAgent());
  const b = account({ mcp: true, username: "bot.two" }, fakeAgent("Bot Two", OTHER));
  const ctx = context([a, b], { graphics: b });
  let r = await call(ctx, "look", { account: "Bot One" });
  assert.match(r.text, /Bot Two has now.*takeGraphics: true/s);
  ctx.viewer.graphicsSession = () => a;
  r = await call(ctx, "look", { account: "Bot One", object: BOX });
  assert.equal(r.content[1].type, "image");
  assert.equal(r.content[1].mimeType, "image/jpeg");
  assert.match(r.content[0].text, /looking at object "Sign"/);
});

test("look can wait until the scene is fully rendered, and viewer_info shows the flag", async () => {
  const a = account({ mcp: true }, fakeAgent());
  const ctx = context([a], { graphics: a });
  const asked = [];
  let state = { rendered: true, loading: 0, waited: 4200 };
  ctx.viewer.capture = async (s, opts) => (asked.push(opts), { base64: "AAAA", camera: [1, 2, 3], note: "", ...state });
  ctx.viewer.renderState = (s) => (s === a ? { rendered: state.rendered, loading: state.loading } : null);
  // without the option nothing waits, and the answer still says a rendered scene was one
  let r = await call(ctx, "look", { object: BOX });
  assert.equal(asked[0].waitRendered, 0);
  assert.equal(asked[0].settle, 3000);
  r = await call(ctx, "look", { object: BOX, waitRendered: true });
  assert.equal(asked[1].waitRendered, 30000);
  assert.equal(asked[1].settle, 0, "waiting for the scene stands in for settle");
  assert.match(r.content[0].text, /fully rendered \(waited 4\.2 s\)/);
  r = await call(ctx, "look", { object: BOX, waitRendered: true, maxWait: 500, settle: 2 });
  assert.equal(asked[2].waitRendered, 120000);
  assert.equal(asked[2].settle, 2000);
  state = { rendered: false, loading: 7, waited: 30000 };
  r = await call(ctx, "look", { object: BOX, waitRendered: true });
  assert.match(r.content[0].text, /not fully rendered after 30 s: 7 textures or meshes were still loading/);
  assert.equal(r.content[1].type, "image", "the picture is taken anyway");
  let info = await call(ctx, "viewer_info");
  assert.deepEqual([info.data.accounts[0].rendered, info.data.accounts[0].loading], [false, 7]);
  state = { rendered: true, loading: 0 };
  info = await call(ctx, "viewer_info");
  assert.equal(info.data.accounts[0].rendered, true);
  // an account without the 3D view has no such flag
  ctx.viewer.graphicsSession = () => null;
  info = await call(ctx, "viewer_info");
  assert.equal("rendered" in info.data.accounts[0], false);
});

test("notices are listed and answered by button label", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  s.agent.emit("script-dialog", { objectId: BOX, objectName: "Door", owner: "Jane", message: "Open?", channel: -5, buttons: ["Open", "Lock"] });
  const list = await call(ctx, "notices");
  const n = list.data.notices[0];
  assert.deepEqual(n.buttons, ["Open", "Lock", "Ignore"]);
  assert.equal(n.kind, "dialog");
  assert.equal(n.from.object, BOX);
  const r = await call(ctx, "notice_answer", { notice: n.id, button: "lock", wait: 0 });
  assert.equal(r.data.pressed, "Lock");
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "replyDialog").slice(2), [1, "Lock"]);
  assert.equal(s.notices.length, 0);
});

test("teleport by SLURL waits for the arrival", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const r = await call(ctx, "teleport", { slurl: "http://maps.secondlife.com/secondlife/Ahern/10/20/30" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(s.agent.calls.find((c) => c[0] === "teleportTo"), ["teleportTo", "Ahern", 10, 20, 30]);
});

test("im_send finds people by name and opens a tab", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const r = await call(ctx, "im_send", { to: "Jane Resident", text: "hello" });
  assert.equal(r.data.id, OTHER);
  assert.ok(s.tabs.has(`im:${OTHER}`));
  assert.equal(s.agent.calls.find((c) => c[0] === "sendIM")[1], OTHER);
});

test("rotate turns a vector by a quaternion", () => {
  const q = [0, 0, Math.SQRT1_2, Math.SQRT1_2]; // 90° about z
  rotate(q, [1, 0, 0]).forEach((v, i) => assert.ok(Math.abs(v - [0, 1, 0][i]) < 1e-9));
});

// ---------------------------------------------------------------------------
// uploads
// ---------------------------------------------------------------------------
function uploadAgent() {
  const a = fakeAgent();
  a.inventory = { root: "root", folders: new Map([["root", { id: "root", name: "My Inventory" }], ["tex", { id: "tex", parent: "root", name: "Textures", type: 0 }]]), kids: () => ({ folders: new Set(["tex"]) }), fetch: async () => {}, fetchItems: async () => {} };
  a.transfers = {
    async upload(cap, body, bytes) {
      a.calls.push(["upload", cap, body, bytes]);
      return { state: "complete", new_asset: "ffffffff-0000-0000-0000-000000000006", new_inventory_item: "ffffffff-0000-0000-0000-000000000007" };
    },
  };
  return a;
}
const fakeTexture = async (data, opts) => ({ bytes: Uint8Array.from([0xff, 0x4f, 0xff, 0x51]), width: 256, height: 128, original: { width: 300, height: 150 }, alpha: false, opts });

test("upload_inline makes a texture: encoded, sent to NewFileAgentInventory with the fee, in Textures", async () => {
  const s = account({ mcp: true }, uploadAgent());
  const ctx = context([s], { toTexture: fakeTexture });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]).toString("base64");
  const r = await call(ctx, "upload_inline", { name: "My sign", base64: png, options: { maxSize: 512 } });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.state, "done");
  assert.equal(r.data.result.assetId, "ffffffff-0000-0000-0000-000000000006");
  assert.equal(r.data.result.itemId, "ffffffff-0000-0000-0000-000000000007");
  assert.equal(r.data.result.fee, "L$10");
  const [, cap, body, bytes] = s.agent.calls.find((c) => c[0] === "upload");
  assert.equal(cap, "NewFileAgentInventory");
  assert.equal(body.asset_type, "texture");
  assert.equal(body.name, "My sign");
  assert.equal(body.folder_id.v, "tex");
  assert.equal(body.expected_upload_cost.v, 10);
  assert.deepEqual([...bytes], [0xff, 0x4f, 0xff, 0x51]);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: uploading texture "My sign" \(256×128, L\$10\)/);
});

test("upload_begin gives a one-use URL; a second send, a wrong id and too little L$ are refused", async () => {
  const s = account({ mcp: true }, uploadAgent());
  const ctx = context([s], { toTexture: fakeTexture });
  const b = await call(ctx, "upload_begin", { name: "Wall" });
  assert.match(b.data.url, /^http:\/\/127\.0\.0\.1:8082\/mcp\/upload\/r\/[0-9a-f]{48}$/);
  assert.equal(b.data.fee, "L$10");
  const id = b.data.uploadId;
  const done = await ctx.uploads.receive(id, Uint8Array.from([1, 2, 3]));
  assert.equal(done.state, "done");
  await assert.rejects(ctx.uploads.receive(id, Uint8Array.from([1])), (e) => e.status === 409);
  await assert.rejects(ctx.uploads.receive("0".repeat(48), Uint8Array.from([1])), (e) => e.status === 403);
  const st = await call(ctx, "upload_status", { upload: id });
  assert.equal(st.data.result.width, 256);
  s.balance = 3;
  const poor = await call(ctx, "upload_begin", { name: "Floor" });
  const v = await ctx.uploads.receive(poor.data.uploadId, Uint8Array.from([1]));
  assert.equal(v.state, "failed");
  assert.match(v.error, /costs L\$10 and Bot One has L\$3/);
  const bad = await call(ctx, "upload_begin", { name: "x", options: { kind: "mesh" } });
  assert.match(bad.text, /Unknown option "kind"/);
});

test("texture uploads use the account's own price from its login benefits (L$0 for some accounts)", async () => {
  const a = uploadAgent();
  a.benefits = { texture_upload_cost: 0, animation_upload_cost: 0 };
  const s = account({ mcp: true }, a);
  const ctx = context([s], { toTexture: fakeTexture });
  const b = await call(ctx, "upload_begin", { name: "Free" });
  assert.equal(b.data.fee, "L$0", "the account's price, not the region's flat L$10");
  const r = await call(ctx, "upload_inline", { name: "Free", base64: Buffer.from([1, 2, 3]).toString("base64") });
  assert.equal(r.data.state, "done", r.text);
  assert.equal(r.data.result.fee, "L$0");
  const [, , body] = a.calls.find((c) => c[0] === "upload");
  assert.equal(body.expected_upload_cost.v, 0, "the benefit price, not the region's flat L$10");
});

test("a refused upload fee is retried with the other prices the grid may want; nothing is charged twice", async () => {
  const a = uploadAgent();
  const offered = [];
  a.transfers.upload = async (cap, body) => {
    offered.push(body.expected_upload_cost.v);
    if (body.expected_upload_cost.v !== 0) throw new Error("The server expects a different upload fee");
    return { state: "complete", new_asset: "ffffffff-0000-0000-0000-000000000006", new_inventory_item: "ffffffff-0000-0000-0000-000000000007" };
  };
  const s = account({ mcp: true }, a);
  const ctx = context([s], { toTexture: fakeTexture });
  const r = await call(ctx, "upload_inline", { name: "Retry", base64: Buffer.from([1, 2, 3]).toString("base64") });
  assert.equal(r.data.state, "done", r.text);
  assert.deepEqual(offered, [10, 0], "L$10 refused, then L$0 taken");
  assert.equal(r.data.result.fee, "L$0");
  // a grid that refuses every fee: a clear error, and other refusals are not retried
  a.transfers.upload = async (cap, body) => {
    offered.push(body.expected_upload_cost.v);
    throw new Error("The server expects a different upload fee");
  };
  const no = await call(ctx, "upload_inline", { name: "No", base64: Buffer.from([1]).toString("base64") });
  assert.equal(no.isError, true);
  assert.match(no.text, /refused every upload fee tried \(L\$10, L\$0\).*Nothing was charged/);
  offered.length = 0;
  a.transfers.upload = async (cap, body) => {
    offered.push(body.expected_upload_cost.v);
    throw new Error("Upload refused: inventory full");
  };
  const other = await call(ctx, "upload_inline", { name: "Full", base64: Buffer.from([1]).toString("base64") });
  assert.equal(other.isError, true);
  assert.match(other.text, /inventory full/);
  assert.deepEqual(offered, [10], "only fee refusals are retried");
});

// a grid that quotes a mesh's fee, then takes the model at the uploader URL
function meshAgent(fee = 12) {
  const a = uploadAgent();
  a.inventory.folders.set("obj", { id: "obj", parent: "root", name: "Objects", type: 6 });
  a.region.caps = { NewFileAgentInventory: "https://sim/cap/nfai" };
  a.caps = {
    async llsd(url, body) {
      a.calls.push(["quote", url, body]);
      return { state: "upload", uploader: "https://sim/cap/uploader", upload_price: fee, data: { model_streaming_cost: 2.4, physics_cost: 0.7, simulation_cost: 0.5, upload_price: fee } };
    },
    async request(url, opts) {
      a.calls.push(["send", url, opts.body]);
      return { ok: true, status: 200, bytes: new TextEncoder().encode(toXML({ state: "complete", new_asset: "ffffffff-0000-0000-0000-000000000016", new_inventory_item: "ffffffff-0000-0000-0000-000000000017" })) };
    },
  };
  return a;
}

test("upload_inline type mesh: the model is quoted, then sent to the uploader, and lands in Objects", async () => {
  const s = account({ mcp: true }, meshAgent());
  const ctx = context([s]);
  const model = glb({ prims: [{ ...box([-1, 0, -1], [1, 0.5, 1]), material: 0 }], materials: [{ name: "Stone", color: [0.2, 0.2, 0.2, 1] }] });
  const r = await call(ctx, "upload_inline", { name: "Bench", type: "mesh", base64: Buffer.from(model).toString("base64") });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.type, "mesh");
  assert.equal(r.data.state, "done");
  const res = r.data.result;
  assert.equal(res.itemId, "ffffffff-0000-0000-0000-000000000017");
  assert.equal(res.fee, "L$12");
  assert.equal(res.landImpact, 2);
  assert.deepEqual(res.size, [2, 2, 0.5]);
  assert.equal(res.faces[0].name, "Stone");
  assert.match(res.use, /inventory_rez \{"item": "ffffffff-0000-0000-0000-000000000017"\}/);

  const [, url, body] = s.agent.calls.find((c) => c[0] === "quote");
  assert.equal(url, "https://sim/cap/nfai");
  assert.equal(body.asset_type, "mesh");
  assert.equal(body.inventory_type, "object");
  assert.equal(body.folder_id.v, "obj");
  assert.equal(body.texture_folder_id.v, "tex");
  const inst = body.asset_resources.instance_list[0];
  assert.equal(inst.mesh, 0);
  assert.deepEqual(inst.scale.map((v) => v.v), [2, 2, 0.5]);
  assert.equal(inst.face_list.length, 1);
  const asset = body.asset_resources.mesh_list[0];
  assert.ok(asset instanceof Uint8Array && asset.length > 100);
  const sent = s.agent.calls.find((c) => c[0] === "send");
  assert.equal(sent[1], "https://sim/cap/uploader");
  assert.equal(sent[2], body.asset_resources, "the uploader gets the same resources");
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: uploading mesh "Bench" \(12 triangles, 1 face, L\$12\)/);
});

test("mesh uploads: quote charges nothing, a fee over maxFee stops it, bad models and options are refused", async () => {
  const model = Buffer.from(glb({ prims: [box([0, 0, 0], [1, 1, 1])] })).toString("base64");
  const s = account({ mcp: true }, meshAgent(80));
  const ctx = context([s]);
  const q = await call(ctx, "upload_inline", { name: "Cube", type: "mesh", base64: model, options: { quote: true } });
  assert.equal(q.data.result.quote, true);
  assert.equal(q.data.result.fee, "L$80");
  assert.ok(!s.agent.calls.some((c) => c[0] === "send"));

  const over = await call(ctx, "upload_inline", { name: "Cube", type: "mesh", base64: model, options: { maxFee: 50 } });
  assert.equal(over.isError, true);
  assert.match(over.text, /costs L\$80, more than options\.maxFee \(L\$50\)\. Nothing was charged/);
  assert.ok(!s.agent.calls.some((c) => c[0] === "send"));
  // without maxFee there is no cap
  const ok = await call(ctx, "upload_inline", { name: "Cube", type: "mesh", base64: model });
  assert.equal(ok.data.state, "done");
  // nor on how many uploads follow each other
  for (let i = 0; i < 4; i++) assert.equal((await call(ctx, "upload_inline", { name: "Cube", type: "mesh", base64: model })).data.state, "done");

  const junk = await call(ctx, "upload_inline", { name: "x", type: "mesh", base64: Buffer.from("hello").toString("base64") });
  assert.match(junk.text, /not a glTF model/);
  const opt = await call(ctx, "upload_begin", { name: "x", type: "mesh", options: { maxSize: 512 } });
  assert.match(opt.text, /Unknown option "maxSize" for a mesh/);
  const b = await call(ctx, "upload_begin", { name: "x", type: "mesh" });
  assert.match(b.data.how, /model\.glb/);
  assert.match(b.data.fee, /quoted by the grid/);

  // the grid's refusal comes back in its words
  s.agent.caps.llsd = async () => ({ state: "error", error: { message: "Invalid request", errors: [{ message: "Mesh upload not allowed: payment info on file needed" }] } });
  const no = await call(ctx, "upload_inline", { name: "Cube", type: "mesh", base64: model, options: { maxFee: 100 } });
  assert.match(no.text, /refused the mesh: Invalid request; Mesh upload not allowed/);
});

// animations: a BVH made into an .anim, or an .anim sent as it is, at the fixed fee into Animations
function animAgent() {
  const a = uploadAgent();
  a.inventory.folders.set("anims", { id: "anims", parent: "root", name: "Animations", type: 20 });
  return a;
}
const WAVE_BVH = `HIERARCHY
ROOT hip
{
  OFFSET 0 0 0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
  JOINT rShldr
  {
    OFFSET -5 20 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    End Site { OFFSET -10 0 0 }
  }
}
MOTION
Frames: 4
Frame Time: 0.5
0 40 0 0 0 0 0 0 0
0 40 0 0 0 0 80 0 0
0 40 0 0 0 0 60 0 0
0 40 0 0 0 0 80 0 0
`;

test("upload_inline type animation: a BVH becomes an .anim, sent at the fixed fee into Animations", async () => {
  const s = account({ mcp: true }, animAgent());
  const ctx = context([s], { skeleton: () => null });
  const r = await call(ctx, "upload_inline", { name: "Wave", type: "animation", base64: Buffer.from(WAVE_BVH).toString("base64"), options: { loop: true, priority: 4, handPose: "relaxed right" } });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.type, "animation");
  const res = r.data.result;
  assert.equal(res.itemId, "ffffffff-0000-0000-0000-000000000007");
  assert.equal(res.format, "bvh");
  assert.deepEqual(res.joints, ["mShoulderRight"]);
  assert.equal(res.duration, 1);
  assert.equal(res.priority, 4);
  assert.equal(res.loop, true);
  assert.equal(res.handPose, "relaxed right");
  assert.equal(res.fee, "L$10");
  assert.match(res.use, /object_content_add \{"item": "ffffffff-0000-0000-0000-000000000007"\}/);
  assert.match(res.use, /llStartAnimation\("Wave"\)/);

  const [, cap, body, bytes] = s.agent.calls.find((c) => c[0] === "upload");
  assert.equal(cap, "NewFileAgentInventory");
  assert.equal(body.asset_type, "animatn");
  assert.equal(body.inventory_type, "animation");
  assert.equal(body.folder_id.v, "anims");
  assert.equal(body.expected_upload_cost.v, 10);
  const anim = parseAnim(bytes);
  assert.equal(anim.priority, 4);
  assert.equal(anim.handPose, 7);
  assert.deepEqual(anim.joints.map((j) => j.name), ["mShoulderRight"]);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: uploading animation "Wave" \(BVH, 1 s, 1 joint, L\$10\)/);

  // the .anim the BVH became goes up again as it is
  const again = await call(ctx, "upload_inline", { name: "Wave 2", type: "animation", base64: Buffer.from(bytes).toString("base64") });
  assert.equal(again.data.result.format, "anim");
  const sent = s.agent.calls.filter((c) => c[0] === "upload").at(-1)[3];
  assert.deepEqual([...sent], [...bytes]);
});

// sounds: an audio file made into Ogg Vorbis (one channel, 44.1 kHz), at the fixed fee into Sounds
function soundAgent() {
  const a = uploadAgent();
  a.inventory.folders.set("sounds", { id: "sounds", parent: "root", name: "Sounds", type: 1 });
  return a;
}
/** A 16-bit PCM WAV of a tone: `seconds` long, `channels` channels at `rate`. */
function wav(seconds, { rate = 22050, channels = 2 } = {}) {
  const frames = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + frames * channels * 2);
  b.write("RIFF", 0); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * 2, 28);
  b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(frames * channels * 2, 40);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) b.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 12000), 44 + (i * channels + c) * 2);
  return b;
}

test("upload_inline type sound: a WAV becomes Ogg Vorbis with one channel at 44.1 kHz, sent at the fixed fee into Sounds", async () => {
  const { oggVorbisInfo } = await import("../client/src/mcp/sound.js");
  const s = account({ mcp: true }, soundAgent());
  s.agent.benefits = { sound_upload_cost: 10 };
  const ctx = context([s]);
  const r = await call(ctx, "upload_inline", { name: "Beep", type: "sound", base64: wav(1.5).toString("base64") });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.type, "sound");
  const res = r.data.result;
  assert.equal(res.itemId, "ffffffff-0000-0000-0000-000000000007");
  assert.equal(res.duration, 1.5);
  assert.equal(res.converted, true);
  assert.deepEqual(res.original, { format: "wav", channels: 2, rate: 22050, duration: 1.5 });
  assert.equal(res.fee, "L$10");
  assert.match(res.use, /llPlaySound\("/);
  const [, cap, body, bytes] = s.agent.calls.find((c) => c[0] === "upload");
  assert.equal(cap, "NewFileAgentInventory");
  assert.equal(body.asset_type, "sound");
  assert.equal(body.inventory_type, "sound");
  assert.equal(body.folder_id.v, "sounds");
  assert.equal(body.expected_upload_cost.v, 10);
  // what went up is what the grid keeps
  const ogg = oggVorbisInfo(bytes);
  assert.deepEqual([ogg.channels, ogg.rate], [1, 44100]);
  assert.ok(Math.abs(ogg.duration - 1.5) < 0.01, `1.5 s, got ${ogg.duration}`);
  assert.equal(res.oggBytes, bytes.length);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: uploading sound "Beep" \(1\.5 s, L\$10\)/);

  // that Ogg Vorbis file goes up again as it is
  const again = await call(ctx, "upload_inline", { name: "Beep 2", type: "sound", base64: Buffer.from(bytes).toString("base64") });
  assert.equal(again.data.result.converted, false);
  assert.deepEqual([...s.agent.calls.filter((c) => c[0] === "upload").at(-1)[3]], [...bytes]);
});

test("sound uploads: too long, unreadable files and wrong options are refused before anything is charged", async () => {
  const s = account({ mcp: true }, soundAgent());
  const ctx = context([s]);
  const b = await call(ctx, "upload_begin", { name: "Song", type: "sound" });
  assert.equal(b.isError, undefined, b.text);
  assert.match(b.data.how, /sound\.wav/);
  assert.equal(b.data.fee, "L$10");
  const long = await call(ctx, "upload_inline", { name: "Song", type: "sound", base64: wav(31, { rate: 8000, channels: 1 }).toString("base64") });
  assert.match(long.text, /31 seconds long.*at most 30.*options\.trim/s);
  const junk = await call(ctx, "upload_inline", { name: "x", type: "sound", base64: Buffer.from("hello there, not audio").toString("base64") });
  assert.match(junk.text, /WAV/);
  const opt = await call(ctx, "upload_begin", { name: "x", type: "sound", options: { loop: true } });
  assert.match(opt.text, /Unknown option "loop" for a sound/);
  assert.equal(s.agent.calls.filter((c) => c[0] === "upload").length, 0);
  // trimmed to the first 30 seconds when asked
  const cut = await call(ctx, "upload_inline", { name: "Song", type: "sound", base64: wav(31, { rate: 8000, channels: 1 }).toString("base64"), options: { trim: true } });
  assert.equal(cut.isError, undefined, cut.text);
  assert.deepEqual([cut.data.result.duration, cut.data.result.trimmed], [30, true]);
});

test("sound files are told apart and WAV samples read in every width", async () => {
  const { soundFormat, decodeWav, resample, mixToMono } = await import("../client/src/mcp/sound.js");
  assert.equal(soundFormat(wav(0.1)), "wav");
  assert.equal(soundFormat(Buffer.from("OggS\0\0\0\0\0\0\0\0\0")), "ogg");
  assert.equal(soundFormat(Buffer.from("ID3\x04\0\0\0\0\0\0\0\0")), "mp3");
  assert.equal(soundFormat(Buffer.from("hello there, not audio")), null);
  const w = decodeWav(wav(0.5, { rate: 8000, channels: 2 }));
  assert.deepEqual([w.rate, w.channels.length, w.channels[0].length], [8000, 2, 4000]);
  assert.ok(Math.abs(Math.max(...w.channels[0]) - 12000 / 32768) < 0.01);
  // 8-bit and 24-bit samples
  const head = (bits, n) => {
    const b = Buffer.from(wav(0, { rate: 8000, channels: 1 }).subarray(0, 44));
    b.writeUInt16LE(bits / 8, 32); b.writeUInt16LE(bits, 34); b.writeUInt32LE(n, 40);
    return b;
  };
  assert.deepEqual([...decodeWav(Buffer.concat([head(8, 3), Buffer.from([0, 128, 255])])).channels[0]].map((v) => +v.toFixed(2)), [-1, 0, 0.99]);
  assert.deepEqual([...decodeWav(Buffer.concat([head(24, 6), Buffer.from([0, 0, 0x80, 0, 0, 0x40])])).channels[0]], [-1, 0.5]);
  assert.deepEqual([...mixToMono([Float32Array.of(1, 0), Float32Array.of(0, 0.5)])], [0.5, 0.25]);
  assert.equal(resample(new Float32Array(8000), 8000, 44100).length, 44100);
  assert.equal(resample(new Float32Array(96000), 96000, 44100).length, 44100);
});

test("animation uploads: bad files, options and balances are refused before anything is charged", async () => {
  const s = account({ mcp: true }, animAgent());
  const ctx = context([s], { skeleton: () => null });
  const b64 = (t) => Buffer.from(t).toString("base64");
  const junk = await call(ctx, "upload_inline", { name: "x", type: "animation", base64: b64("hello there") });
  assert.match(junk.text, /not an \.anim file/);
  const hips = await call(ctx, "upload_inline", { name: "x", type: "animation", base64: b64(WAVE_BVH.replace("ROOT hip", "ROOT Hips")) });
  assert.match(hips.text, /root joint is "Hips"/);
  const pose = await call(ctx, "upload_begin", { name: "x", type: "animation", options: { handPose: "jazz hands" } });
  assert.match(pose.text, /options\.handPose is one of: spread, relaxed/);
  const pri = await call(ctx, "upload_begin", { name: "x", type: "animation", options: { priority: 7 } });
  assert.match(pri.text, /options\.priority is a whole number 0\.\.6/);
  const mesh = await call(ctx, "upload_begin", { name: "x", type: "animation", options: { maxFee: 5 } });
  assert.match(mesh.text, /Unknown option "maxFee" for an animation/);
  assert.ok(!s.agent.calls.some((c) => c[0] === "upload"));

  const b = await call(ctx, "upload_begin", { name: "Dance", type: "animation" });
  assert.equal(b.data.fee, "L$10");
  assert.match(b.data.how, /motion\.bvh or animation\.anim/);
  s.balance = 3;
  const v = await ctx.uploads.receive(b.data.uploadId, new TextEncoder().encode(WAVE_BVH));
  assert.equal(v.state, "failed");
  assert.match(v.error, /costs L\$10 and Bot One has L\$3/);
  assert.ok(!s.agent.calls.some((c) => c[0] === "upload"));
});

// ---------------------------------------------------------------------------
// the relay: requests carried to the page that holds the token
// ---------------------------------------------------------------------------
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) reject(new Error("too large"));
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
  });
}

test("the relay passes /mcp to the page whose token it carries, and uploads by route", async () => {
  const server = http.createServer(async (req, res) => {
    if (!(await mcp.handle(req, res, new URL(req.url, "http://x"), readBody))) res.writeHead(404).end();
  });
  const mcp = attachMcp(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = "jmv_" + "a".repeat(40);
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws/mcp`);
  const seen = [];
  const registered = new Promise((resolve) =>
    ws.on("message", (data) => {
      const m = JSON.parse(data);
      if (m.type === "registered") return resolve(m.route);
      if (m.type !== "req") return;
      seen.push(m);
      // a file the page made goes back as bytes
      if (m.kind === "file") return ws.send(JSON.stringify({ type: "res", id: m.id, status: 200, contentType: "audio/wav", body64: Buffer.from([82, 73, 70, 70, 0, 255]).toString("base64") }));
      const body = m.kind === "rpc" ? JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(m.body).id, result: { echo: JSON.parse(m.body).method } }) : JSON.stringify({ ok: true, got: Buffer.from(m.data64, "base64").length });
      ws.send(JSON.stringify({ type: "res", id: m.id, status: 200, contentType: "application/json", body }));
    }),
  );
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ type: "register", token }));
  const route = await registered;
  assert.equal(route, routeOf(token));
  try {
    const info = await (await fetch(`${base}/mcp`)).json();
    assert.equal(info.transport, "streamable-http");
    const post = (auth) => fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) });
    let r = await post(token);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { jsonrpc: "2.0", id: 9, result: { echo: "ping" } });
    r = await post("jmv_" + "b".repeat(40));
    assert.equal(r.status, 401);
    assert.match((await r.json()).error.message, /No multiviewer page with this token/);
    r = await post(null);
    assert.equal(r.status, 401);
    const id = "1".repeat(48);
    r = await fetch(`${base}/mcp/upload/${route}/${id}`, { method: "PUT", body: Buffer.alloc(1000, 7) });
    assert.deepEqual(await r.json(), { ok: true, got: 1000 });
    assert.equal(seen.at(-1).upload, id);
    r = await fetch(`${base}/mcp/upload/${"0".repeat(32)}/${id}`, { method: "PUT", body: "x" });
    assert.equal(r.status, 404);
    assert.equal(seen.length, 2, "only the page's own requests reached it");
    r = await fetch(`${base}/mcp/file/${route}/${id}`);
    assert.equal(r.headers.get("content-type"), "audio/wav");
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [82, 73, 70, 70, 0, 255]);
    assert.equal(seen.at(-1).file, id);
    assert.equal((await fetch(`${base}/mcp/file/${route}/${id}`, { method: "PUT", body: "x" })).status, 405);
    assert.equal((await fetch(`${base}/mcp/file/${"0".repeat(32)}/${id}`)).status, 404);
    assert.equal(seen.length, 3);
  } finally {
    ws.close();
    server.close();
  }
});

test("object_permissions sets the next owner's permissions on every prim and on the items in them", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const ag = s.agent;
  const sent = [];
  ag.builder.setPermissions = (r, ids, field, on, mask) => sent.push(["perm", ids, field, on, mask]);
  ag.builder.content.set(77, [
    { itemId: "99999999-0000-0000-0000-000000000001", parent: BOX, name: "Boat", type: 10, invType: "script", owner: ME, baseMask: 0x7fffffff, ownerMask: 0x7fffffff, nextOwnerMask: 0x82000 },
    { itemId: "99999999-0000-0000-0000-000000000002", parent: BOX, name: "row", type: 20, invType: "animation", owner: ME, baseMask: 0x7fffffff, ownerMask: 0x7fffffff, nextOwnerMask: 0x8a000 },
    // its creator allowed no modify: it can't give more
    { itemId: "99999999-0000-0000-0000-000000000003", parent: BOX, name: "Bought", type: 7, invType: "notecard", owner: ME, baseMask: 0x8a000, ownerMask: 0x8a000, nextOwnerMask: 0x82000 },
    // already full
    { itemId: "99999999-0000-0000-0000-000000000004", parent: BOX, name: "Full", type: 7, invType: "notecard", owner: ME, baseMask: 0x7fffffff, ownerMask: 0x7fffffff, nextOwnerMask: 0x8e000 },
  ]);
  ag.builder.updateContent = (r, localId, it) => {
    sent.push(["update", localId, it.itemId, it.nextOwnerMask]);
    const list = ag.builder.content.get(localId);
    Object.assign(list.find((x) => x.itemId === it.itemId), { nextOwnerMask: it.nextOwnerMask });
  };
  // the grid answers a fresh select with the new properties
  ag.builder.select = (r, ids) => setTimeout(() => ag.emit("object-properties-full", { id: BOX, name: "Sign", owner: ME, ownerMask: 0x7fffffff, nextOwnerMask: 0x8e000 }), 5);
  let r = await call(ctx, "object_permissions", { object: BOX, modify: true, copy: true, transfer: true });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(sent[0], ["perm", [77], 0x10, true, 0x4000 | 0x8000 | 0x2000]);
  const updates = sent.filter((x) => x[0] === "update");
  assert.deepEqual(updates.map((x) => [x[2].slice(-1), x[3]]), [["1", 0x8e000], ["2", 0x8e000], ["3", 0x8a000]]);
  assert.equal(r.data.nextOwner, "modify, copy, transfer");
  assert.deepEqual(r.data.contents.map((x) => [x.name, x.nextOwner]), [["Boat", "modify, copy, transfer"], ["row", "modify, copy, transfer"], ["Bought", "copy, transfer"]]);
  assert.match(r.data.note, /1 item\(s\) did not take/);
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: set the next owner's permissions of "Sign" and 3 items/);
  // turning one off
  sent.length = 0;
  r = await call(ctx, "object_permissions", { object: BOX, modify: false, contents: false });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(sent, [["perm", [77], 0x10, false, 0x4000]]);
  assert.match((await call(ctx, "object_permissions", { object: BOX })).text, /Give modify, copy and\/or transfer/);
  // someone else's object
  ag.builder.properties.get(BOX).owner = OTHER;
  ag.region.objects.get(77).flags = 0;
  assert.match((await call(ctx, "object_permissions", { object: BOX, copy: true })).text, /may not modify/);
});

test("inventory_give offers an item to an avatar by id, known name or people search", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const ag = s.agent;
  const BOAT = "abcdef00-0000-0000-0000-0000000000b0";
  const SILJE = "51111111-0000-0000-0000-000000000005";
  ag.inventory.items.set(BOAT, { id: BOAT, parent: "10000000-0000-0000-0000-000000000000", name: "Boat", type: 6, invType: 6, owner: ME, ownerMask: 0x7fffffff, nextOwnerMask: 0x8e000 });
  ag.inventory.give = (to, it) => ag.calls.push(["give", to, it.id]);
  ag.directory = {
    people(text, start, onUpdate) {
      ag.calls.push(["people", text]);
      setTimeout(() => onUpdate([{ id: "71111111-0000-0000-0000-000000000007", name: "Siljje Starchilde" }, { id: SILJE, name: "Siljje Starchild" }], false), 5);
      return () => ag.calls.push(["people-stop"]);
    },
  };
  let r = await call(ctx, "inventory_give", { item: BOAT, to: "Siljje Starchild" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(ag.calls.find((c) => c[0] === "give"), ["give", SILJE, BOAT]);
  assert.equal(r.data.nextOwner, "modify, copy, transfer");
  assert.match(r.data.note, /copy stays/);
  assert.ok(ag.calls.some((c) => c[0] === "people-stop"));
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: offered "Boat"/);
  // a name it knows needs no search; a UUID neither
  const searches = ag.calls.filter((c) => c[0] === "people").length;
  r = await call(ctx, "inventory_give", { item: BOAT, to: "jane resident" });
  assert.equal(r.data.id, OTHER);
  r = await call(ctx, "inventory_give", { item: BOAT, to: OTHER.toUpperCase() });
  assert.equal(r.data.id, OTHER);
  assert.equal(ag.calls.filter((c) => c[0] === "people").length, searches);
  // nobody by that name; itself; no-transfer
  ag.directory.people = (text, start, onUpdate) => (setTimeout(() => onUpdate([{ id: SILJE, name: "Someone Else" }], true), 5), () => {});
  assert.match((await call(ctx, "inventory_give", { item: BOAT, to: "Nobody Here" })).text, /No one called "Nobody Here".*Someone Else/);
  assert.match((await call(ctx, "inventory_give", { item: BOAT, to: ME })).text, /this account itself/);
  ag.inventory.items.get(BOAT).ownerMask = 0x7fffffff & ~0x2000;
  assert.match((await call(ctx, "inventory_give", { item: BOAT, to: OTHER })).text, /no-transfer/);
});

test("inventory_folder_create, inventory_rename and inventory_move change the account's own inventory", async () => {
  const { Inventory } = await import("../client/src/session/inventory.js");
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const ag = s.agent;
  const sent = [];
  ag.region.circuit = { send: (name, blocks) => sent.push([name, blocks]) };
  const inv = (ag.inventory = new Inventory(ag));
  const id = (n) => `f0000000-0000-0000-0000-0000000000${n}`;
  const [ROOT, OBJECTS, TRASH, COF, MINE, SUB, LIB, BOAT, LOCKED, WORN, LIBITEM] = ["01", "02", "03", "04", "05", "06", "07", "11", "12", "13", "14"].map(id);
  inv.root = ROOT;
  inv.trash = TRASH;
  inv.cof = COF;
  for (const f of [
    { id: ROOT, parent: "00000000-0000-0000-0000-000000000000", name: "My Inventory", type: 8 },
    { id: OBJECTS, parent: ROOT, name: "Objects", type: 6 },
    { id: TRASH, parent: ROOT, name: "Trash", type: 14 },
    { id: COF, parent: ROOT, name: "Current Outfit", type: 46 },
    { id: MINE, parent: ROOT, name: "Mine", type: -1 },
    { id: SUB, parent: MINE, name: "Sub", type: -1 },
    { id: LIB, parent: "00000000-0000-0000-0000-000000000000", name: "Library", type: 8, library: true },
  ]) inv.putFolder(f).loaded = true;
  const item = (o) => inv.putItem({ type: 6, invType: 6, owner: ME, creator: ME, ownerMask: 0x7fffffff, nextOwnerMask: 0x8e000, ...o });
  item({ id: BOAT, parent: OBJECTS, name: "Boat" });
  item({ id: LOCKED, parent: OBJECTS, name: "Locked", ownerMask: 0x7fffffff & ~0x4000 });
  item({ id: WORN, parent: COF, name: "Hat link", type: 24 });
  item({ id: LIBITEM, parent: LIB, name: "Library tree", owner: OTHER });

  // a new folder, by path and at the top
  let r = await call(ctx, "inventory_folder_create", { name: " Boats ", parent: "objects" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.path, "Objects/Boats");
  const BOATS = r.data.id;
  assert.equal(sent.at(-1)[0], "CreateInventoryFolder");
  assert.equal(sent.at(-1)[1].FolderData.ParentID, OBJECTS);
  assert.equal(inv.folders.get(BOATS).name, "Boats");
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: made the inventory folder "Objects\/Boats"/);
  r = await call(ctx, "inventory_folder_create", { name: "Top" });
  assert.equal(inv.folders.get(r.data.id).parent, ROOT);
  assert.match((await call(ctx, "inventory_folder_create", { name: "boats", parent: OBJECTS })).text, /already has a folder "Boats"/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "X", parent: "Trash" })).text, /Trash/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "X", parent: COF })).text, /Current Outfit/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "X", parent: LIB })).text, /Library/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "  " })).text, /Give `name`/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "x".repeat(64) })).text, /63 bytes/);
  assert.match((await call(ctx, "inventory_folder_create", { name: "X", parent: "Nowhere" })).text, /no folder "Nowhere"/);

  // renaming an item and a folder
  sent.length = 0;
  r = await call(ctx, "inventory_rename", { item: BOAT, name: "Row|boat" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(sent[0][0], "UpdateInventoryItem");
  assert.equal(new TextDecoder().decode(sent[0][1].InventoryData[0].Name).replace(/\0$/, ""), "Row boat");
  assert.deepEqual([r.data.was, r.data.item.name, inv.items.get(BOAT).name], ["Boat", "Row boat", "Row boat"]);
  r = await call(ctx, "inventory_rename", { folder: "Mine/Sub", name: "Deeper" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(sent.at(-1)[0], "UpdateInventoryFolder");
  assert.deepEqual([r.data.was, r.data.path], ["Sub", "Mine/Deeper"]);
  assert.match((await call(ctx, "inventory_rename", { item: LOCKED, name: "X" })).text, /no-modify/);
  assert.match((await call(ctx, "inventory_rename", { item: LIBITEM, name: "X" })).text, /Library/);
  assert.match((await call(ctx, "inventory_rename", { folder: "Objects", name: "X" })).text, /system folder/);
  assert.match((await call(ctx, "inventory_rename", { folder: ROOT, name: "X" })).text, /system folder/);
  assert.match((await call(ctx, "inventory_rename", { name: "X" })).text, /`item` or `folder`/);
  assert.match((await call(ctx, "inventory_rename", { item: BOAT, folder: "Mine", name: "X" })).text, /`item` or `folder`/);

  // moving items and folders
  sent.length = 0;
  r = await call(ctx, "inventory_move", { items: [BOAT, LOCKED], folders: ["Mine/Deeper"], to: "Objects/Boats" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(sent.map((x) => x[0]), ["MoveInventoryItem", "MoveInventoryItem", "MoveInventoryFolder"]);
  assert.deepEqual(sent[0][1].InventoryData[0], { ItemID: BOAT, FolderID: BOATS, NewName: new Uint8Array(0) });
  assert.deepEqual(sent[2][1].InventoryData[0], { FolderID: SUB, ParentID: BOATS });
  assert.equal(r.data.to, "Objects/Boats");
  assert.deepEqual(r.data.items.map((x) => x.name), ["Row boat", "Locked"]);
  assert.deepEqual(r.data.folders, [{ id: SUB, name: "Deeper", path: "Objects/Boats/Deeper" }]);
  assert.ok(inv.kids(BOATS).items.has(BOAT) && !inv.kids(OBJECTS).items.has(BOAT));
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: moved 3 inventory items and folders to "Objects\/Boats"/);
  // what is there already stays; "" is the top
  sent.length = 0;
  r = await call(ctx, "inventory_move", { items: [BOAT], to: BOATS });
  assert.match(r.data.note, /Already there: Row boat/);
  assert.equal(sent.length, 0);
  r = await call(ctx, "inventory_move", { items: [BOAT], to: "" });
  assert.equal(r.data.to, "My Inventory");
  assert.equal(inv.items.get(BOAT).parent, ROOT);
  // refused, and then nothing of the call moves
  sent.length = 0;
  assert.match((await call(ctx, "inventory_move", { items: [BOAT], to: "Trash" })).text, /does not delete/);
  assert.match((await call(ctx, "inventory_move", { items: [BOAT], to: COF })).text, /Current Outfit/);
  assert.match((await call(ctx, "inventory_move", { items: [BOAT], to: LIB })).text, /Library/);
  assert.match((await call(ctx, "inventory_move", { items: [BOAT, WORN], to: "Mine" })).text, /Current Outfit/);
  assert.match((await call(ctx, "inventory_move", { items: [BOAT, LIBITEM], to: "Mine" })).text, /Library/);
  assert.match((await call(ctx, "inventory_move", { items: [BOAT], folders: ["Objects"], to: "Mine" })).text, /system folder/);
  assert.match((await call(ctx, "inventory_move", { folders: ["Objects/Boats"], to: "Objects/Boats/Deeper" })).text, /into itself/);
  assert.match((await call(ctx, "inventory_move", { folders: [BOATS], to: BOATS })).text, /into itself/);
  assert.match((await call(ctx, "inventory_move", { to: "Mine" })).text, /what to move/);
  assert.match((await call(ctx, "inventory_move", { items: ["f0000000-0000-0000-0000-0000000000ff"], to: "Mine" })).text, /No item with that id/);
  assert.equal(sent.length, 0);
  assert.equal(inv.items.get(BOAT).parent, ROOT);
  const tools = (await import("../client/src/mcp/tools.js")).TOOLS;
  for (const n of ["inventory_folder_create", "inventory_rename", "inventory_move"]) assert.ok(!tools.find((x) => x.name === n).readOnly, n);
});

// ---------------------------------------------------------------------------
// experiences
// ---------------------------------------------------------------------------
const { Experiences, parseMetadata, formatMetadata } = await import("../client/src/session/experiences.js");
const XP_QUEST = "e0000000-0000-0000-0000-000000000001";
const XP_OTHER = "e0000000-0000-0000-0000-000000000002";
const XP_TWIN = "e0000000-0000-0000-0000-000000000003";
const GROUP = "90000000-0000-0000-0000-000000000009";
const XP_NEW = "e0000000-0000-0000-0000-00000000000a";

/** A grid's experience capabilities in memory, behind agent.caps.request; `agent.experiences` is the real client. */
function experienceGrid(agent, { admin = true, estateManager = true, offer = false } = {}) {
  const plain = (v) => (Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? (v.__llsd ? v.v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))) : v);
  const grid = {
    requests: [],
    experiences: new Map([
      [XP_QUEST, { public_id: XP_QUEST, agent_id: ME, group_id: "00000000-0000-0000-0000-000000000000", name: "Quest", description: "A treasure hunt", properties: 0, maturity: 13, slurl: "", extended_metadata: formatMetadata({ marketplace: "https://marketplace.secondlife.com/stores/1", logo: TEX }), quota: 128 }],
      [XP_OTHER, { public_id: XP_OTHER, agent_id: OTHER, group_id: "00000000-0000-0000-0000-000000000000", name: "Dance Floor", description: "Dancing", properties: 16, maturity: 21, slurl: "", extended_metadata: "" }],
      [XP_TWIN, { public_id: XP_TWIN, agent_id: OTHER, group_id: "00000000-0000-0000-0000-000000000000", name: "Dance Floor", description: "Another one", properties: 0, maturity: 13, slurl: "", extended_metadata: "" }],
    ]),
    choices: new Map([[XP_OTHER, "Allow"]]),
    region: { allowed: [XP_QUEST], blocked: [], trusted: [] },
    scripts: new Map(), // item id -> experience id
    owned: [XP_QUEST],
    offer, // the grid offers the account one more
  };
  const caps = {};
  for (const n of ["GetExperienceInfo", "FindExperienceByName", "GetExperiences", "AgentExperiences", "GetAdminExperiences", "GetCreatorExperiences", "GroupExperiences", "ExperiencePreferences", "IsExperienceAdmin", "IsExperienceContributor", "UpdateExperience", "RegionExperiences", "GetMetadata"]) caps[n] = `https://sim.example/cap/${n}`;
  agent.region.caps = caps;
  agent.groups = [{ id: GROUP, name: "Quest Makers" }];
  const answer = (status, data) => ({ status, ok: status >= 200 && status < 300, bytes: new TextEncoder().encode(toXML(data)), contentType: "application/llsd+xml" });
  agent.caps = {
    async request(url, { method = "POST", body } = {}) {
      const u = new URL(url);
      const cap = u.pathname.split("/")[2];
      const data = plain(body);
      grid.requests.push({ cap, method, url, body: data });
      switch (cap) {
        case "GetExperienceInfo": {
          assert.ok(u.pathname.endsWith("/id/"), url);
          const ids = u.searchParams.getAll("public_id");
          return answer(200, { experience_keys: ids.filter((id) => grid.experiences.has(id)).map((id) => grid.experiences.get(id)), error_ids: ids.filter((id) => !grid.experiences.has(id)) });
        }
        case "FindExperienceByName": {
          const q = u.searchParams.get("query").toLowerCase();
          return answer(200, { experience_keys: [...grid.experiences.values()].filter((x) => x.name.toLowerCase().includes(q)) });
        }
        case "GetExperiences":
          return answer(200, { experiences: [...grid.choices].filter(([, p]) => p === "Allow").map(([id]) => id), blocked: [...grid.choices].filter(([, p]) => p === "Block").map(([id]) => id) });
        case "AgentExperiences":
          if (method === "POST") {
            if (!grid.offer) return answer(403, { message: "No experience to acquire" });
            assert.equal(data, null, "acquired without a body");
            grid.offer = false;
            grid.experiences.set(XP_NEW, { public_id: XP_NEW, agent_id: ME, group_id: "00000000-0000-0000-0000-000000000000", name: "New Experience", description: "", properties: 0, maturity: 13, slurl: "", extended_metadata: "" });
            grid.owned.push(XP_NEW);
          }
          return answer(200, { experience_ids: grid.owned, ...(grid.offer ? { purchase: {} } : {}) });
        case "GetAdminExperiences":
        case "GetCreatorExperiences":
          return answer(200, { experience_ids: grid.owned });
        case "GroupExperiences":
          return answer(200, { experience_ids: u.search === `?${GROUP}` ? [XP_QUEST] : [] });
        case "IsExperienceAdmin":
        case "IsExperienceContributor":
          return answer(200, { status: admin && grid.owned.includes(u.searchParams.get("experience_id")) });
        case "ExperiencePreferences": {
          if (method === "PUT") {
            for (const [id, v] of Object.entries(data)) grid.choices.set(id, v.permission);
            return answer(200, data);
          }
          const id = u.search.slice(1);
          if (method === "DELETE") return grid.choices.delete(id), answer(200, {});
          return answer(200, grid.choices.has(id) ? { [id]: { permission: grid.choices.get(id) } } : {});
        }
        case "UpdateExperience": {
          const cur = grid.experiences.get(data.public_id);
          const removed = {};
          if (/forbidden/i.test(data.name)) {
            removed.name = { error_tag: "RestrictedTerm", extra_info: "forbidden" };
            data.name = cur.name;
          }
          const next = { ...cur, ...data };
          grid.experiences.set(next.public_id, next);
          return answer(200, { experience_keys: [next], removed });
        }
        case "RegionExperiences":
          if (method === "GET") return answer(200, grid.region);
          if (!estateManager) return answer(403, { message: "Not an estate manager" });
          grid.region = data;
          return answer(200, grid.region);
        case "GetMetadata":
          return answer(200, grid.scripts.has(data["item-id"]) ? { experience: grid.scripts.get(data["item-id"]) } : {});
      }
      return answer(404, {});
    },
  };
  agent.experiences = new Experiences(agent);
  // a script saved with an experience is compiled for it
  const save = agent.builder.saveTaskScript;
  agent.builder.saveTaskScript = async (r, objectId, itemId, text, opts) => {
    if (opts.experience !== undefined) opts.experience ? grid.scripts.set(itemId, opts.experience) : grid.scripts.delete(itemId);
    else grid.scripts.delete(itemId); // as the grid does: no experience named, none kept
    return save(r, objectId, itemId, text, opts);
  };
  return grid;
}

test("an experience's marketplace link and logo travel as LLSD in a string", () => {
  const text = formatMetadata({ marketplace: "https://example.com/?a=1&b=2", logo: TEX });
  assert.ok(text.startsWith("<llsd><map>"), text);
  assert.match(text, new RegExp(`<key>logo</key><uuid>${TEX}</uuid>`));
  assert.deepEqual(parseMetadata(text), { marketplace: "https://example.com/?a=1&b=2", logo: TEX });
  assert.deepEqual(parseMetadata("not llsd"), {});
});

test("experience_list, experience_search and experience_get tell what an account has to do with experiences", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  // a region without experiences says so
  assert.match((await call(ctx, "experience_list")).text, /offers no experiences/);
  const grid = experienceGrid(s.agent);
  let r = await call(ctx, "experience_list");
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(r.data.owned.map((x) => x.name), ["Quest"]);
  assert.equal(r.data.owned[0].owner, "Bot One");
  assert.deepEqual(r.data.contributor.map((x) => x.id), [XP_QUEST]);
  assert.deepEqual(r.data.allowed.map((x) => [x.name, x.owner, x.maturity, x.gridWide]), [["Dance Floor", "Jane Resident", "moderate", true]]);
  assert.deepEqual(r.data.blocked, []);
  // every experience was asked about in one request
  assert.equal(grid.requests.filter((q) => q.cap === "GetExperienceInfo").length, 1);
  r = await call(ctx, "experience_list", { group: "quest makers" });
  assert.equal(r.data.groupId, GROUP);
  assert.deepEqual(r.data.experiences.map((x) => x.name), ["Quest"]);
  assert.match((await call(ctx, "experience_list", { group: "Nobody" })).text, /no group called "Nobody".*Quest Makers/);
  r = await call(ctx, "experience_search", { query: "dance" });
  assert.deepEqual(r.data.results.map((x) => x.id), [XP_OTHER, XP_TWIN]);
  assert.equal(r.data.results[0].description, "Dancing");
  assert.equal(r.data.more, false);
  // one in full, by name; a name two experiences share needs an id
  r = await call(ctx, "experience_get", { experience: "quest" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.id, XP_QUEST);
  assert.equal(r.data.marketplace, "https://marketplace.secondlife.com/stores/1");
  assert.equal(r.data.logo, TEX);
  assert.equal(r.data.enabled, true);
  assert.deepEqual(r.data.yours, { permission: "none", admin: true, contributor: true });
  // a name goes to one of the account's own (here: one it allowed) before the grid's search
  assert.equal((await call(ctx, "experience_get", { experience: "Dance Floor" })).data.id, XP_OTHER);
  grid.choices.delete(XP_OTHER);
  assert.match((await call(ctx, "experience_get", { experience: "Dance Floor" })).text, /2 experiences are called "Dance Floor": use an id/);
  assert.match((await call(ctx, "experience_get", { experience: "Danc" })).text, /No experience is called exactly "Danc" \(the search found "Dance Floor"/);
  grid.choices.set(XP_OTHER, "Allow");
  r = await call(ctx, "experience_get", { experience: XP_OTHER.toUpperCase() });
  assert.deepEqual(r.data.yours, { permission: "allow", admin: false, contributor: false });
  assert.match((await call(ctx, "experience_get", { experience: "e0000000-0000-0000-0000-00000000dead" })).text, /knows no experience/);
  for (const n of ["experience_list", "experience_search", "experience_get"]) assert.equal((await import("../client/src/mcp/tools.js")).TOOL_BY_NAME.get(n).readOnly, true);
});

test("experience_update changes only what is given and reports what the grid refused", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const grid = experienceGrid(s.agent);
  let r = await call(ctx, "experience_update", { experience: XP_QUEST, description: "A longer hunt", maturity: "moderate", location: "here", private: true, group: "Quest Makers" });
  assert.equal(r.isError, undefined, r.text);
  const sent = grid.requests.find((q) => q.cap === "UpdateExperience").body;
  assert.deepEqual(Object.keys(sent).sort(), ["description", "extended_metadata", "group_id", "maturity", "name", "properties", "public_id", "slurl"]);
  assert.equal(sent.name, "Quest", "what was not given stays");
  assert.equal(sent.maturity, 21);
  assert.equal(sent.properties, 32);
  assert.equal(sent.group_id, GROUP);
  assert.equal(sent.slurl, "http://maps.secondlife.com/secondlife/Sandbox/10/20/30");
  assert.deepEqual(parseMetadata(sent.extended_metadata), { marketplace: "https://marketplace.secondlife.com/stores/1", logo: TEX }, "the logo and link are kept");
  assert.equal(r.data.private, true);
  assert.equal(r.data.group, "Quest Makers");
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: changed the experience "Quest" \(description, maturity, location, group, private\)/);
  // switched off, the link taken away; the privacy set before stays
  r = await call(ctx, "experience_update", { experience: "Quest", enabled: false, marketplace: "", logo: "none" });
  assert.equal(r.data.enabled, false);
  assert.equal(r.data.private, true);
  assert.equal(r.data.marketplace, "");
  assert.equal(r.data.logo, undefined);
  assert.equal(grid.experiences.get(XP_QUEST).properties, 32 | 64);
  // a field the grid refuses
  r = await call(ctx, "experience_update", { experience: XP_QUEST, name: "Forbidden word" });
  assert.equal(r.data.name, "Quest");
  assert.deepEqual(r.data.refused, [{ field: "name", why: "RestrictedTerm", detail: "forbidden" }]);
  // nothing to change, a bad place, someone else's experience
  const updates = grid.requests.filter((q) => q.cap === "UpdateExperience").length;
  assert.match((await call(ctx, "experience_update", { experience: XP_QUEST })).text, /Give what to change/);
  assert.match((await call(ctx, "experience_update", { experience: XP_QUEST, location: "over there" })).text, /location is an SLURL/);
  assert.match((await call(ctx, "experience_update", { experience: XP_OTHER, name: "Mine now" })).text, /does not administer/);
  assert.equal(grid.requests.filter((q) => q.cap === "UpdateExperience").length, updates);
});

test("experience_permission allows, blocks and forgets an experience for the avatar", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const grid = experienceGrid(s.agent);
  let r = await call(ctx, "experience_permission", { experience: "Quest", permission: "allow" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.permission, "allow");
  const put = grid.requests.find((q) => q.cap === "ExperiencePreferences" && q.method === "PUT");
  assert.deepEqual(put.body, { [XP_QUEST]: { permission: "Allow" } });
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: allowed the experience "Quest"/);
  r = await call(ctx, "experience_permission", { experience: XP_OTHER, permission: "block" });
  assert.equal(grid.choices.get(XP_OTHER), "Block");
  assert.deepEqual((await call(ctx, "experience_list")).data.blocked.map((x) => x.id), [XP_OTHER]);
  r = await call(ctx, "experience_permission", { experience: XP_OTHER, permission: "forget" });
  assert.equal(r.data.permission, "none");
  assert.ok(grid.requests.some((q) => q.cap === "ExperiencePreferences" && q.method === "DELETE" && q.url.endsWith(`?${XP_OTHER}`)));
  assert.equal(grid.choices.has(XP_OTHER), false);
  assert.match((await call(ctx, "experience_permission", { experience: XP_QUEST, permission: "maybe" })).text, /allow, block or forget/);
  // the limit holds changes back
  const tight = { ...ctx, limit: (what) => what !== "experience" };
  assert.match((await call(tight, "experience_permission", { experience: XP_QUEST, permission: "block" })).text, /At most 20 experience changes a minute/);
  assert.equal(grid.choices.get(XP_QUEST), "Allow");
});

test("experience_region reads the estate's lists and changes them for an estate manager", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const grid = experienceGrid(s.agent);
  let r = await call(ctx, "experience_region");
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.region, "Sandbox");
  assert.deepEqual(r.data.allowed.map((x) => x.name), ["Quest"]);
  assert.equal(grid.requests.some((q) => q.cap === "RegionExperiences" && q.method === "POST"), false);
  // blocking takes it off the allowed list; trusting another adds it
  r = await call(ctx, "experience_region", { block: ["Quest"], trust: [XP_TWIN] });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(grid.region, { allowed: [], blocked: [XP_QUEST], trusted: [XP_TWIN] });
  assert.deepEqual(r.data.blocked.map((x) => x.name), ["Quest"]);
  assert.equal(r.data.note, undefined);
  r = await call(ctx, "experience_region", { remove: [XP_QUEST], allow: [XP_TWIN] });
  assert.deepEqual(grid.region, { allowed: [XP_TWIN], blocked: [], trusted: [XP_TWIN] });
  assert.match((await call(ctx, "experience_region", { allow: [XP_QUEST], block: [XP_QUEST] })).text, /lists that say the opposite/);
  // someone who does not manage the estate is told so, and nothing changes
  const t = account({ mcp: true }, fakeAgent());
  const other = experienceGrid(t.agent, { estateManager: false });
  r = await call(context([t]), "experience_region", { block: [XP_QUEST] });
  assert.equal(r.isError, true);
  assert.match(r.text, /estate owner or manager.*Not an estate manager/);
  assert.deepEqual(other.region.allowed, [XP_QUEST]);
});

test("object_script compiles a script for an experience, and a rewrite keeps it", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const grid = experienceGrid(s.agent);
  const src = "default { state_entry() { llRequestExperiencePermissions(llGetOwner(), \"\"); } }";
  let r = await call(ctx, "object_script", { object: BOX, name: "Gate", source: src, experience: "Quest" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(r.data.experience, { id: XP_QUEST, name: "Quest" });
  const saves = () => s.agent.calls.filter((c) => c[0] === "saveTaskScript");
  assert.deepEqual(saves().at(-1).slice(1), [BOX, r.data.item, src, { running: true, experience: XP_QUEST }]);
  assert.equal(grid.scripts.get(r.data.item), XP_QUEST);
  // object_contents shows it
  let c = await call(ctx, "object_contents", { object: BOX });
  assert.deepEqual(c.data.items.map((x) => [x.name, x.experience]), [["Gate", { id: XP_QUEST, name: "Quest" }]]);
  // rewritten without naming one: it stays
  r = await call(ctx, "object_script", { object: BOX, replace: "Gate", source: `${src} // v2` });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(saves().at(-1)[4].experience, XP_QUEST);
  assert.deepEqual(r.data.experience, { id: XP_QUEST, name: "Quest" });
  assert.equal(grid.scripts.get(r.data.item), XP_QUEST);
  // taken off
  r = await call(ctx, "object_script", { object: BOX, replace: "Gate", source: src, experience: "none" });
  assert.equal(saves().at(-1)[4].experience, null);
  assert.equal(r.data.experience, null);
  assert.equal(grid.scripts.has(r.data.item), false);
  c = await call(ctx, "object_contents", { object: BOX });
  assert.equal(c.data.items[0].experience, undefined);
  // one the account does not contribute to is refused before anything is written
  const before = s.agent.calls.length;
  r = await call(ctx, "object_script", { object: BOX, source: src, experience: XP_OTHER });
  assert.match(r.text, /may not compile scripts for that experience: it contributes to "Quest"/);
  assert.equal(s.agent.calls.filter((x) => x[0] === "createItem" || x[0] === "saveTaskScript").length, s.agent.calls.slice(0, before).filter((x) => x[0] === "createItem" || x[0] === "saveTaskScript").length);
});

test("saveTaskScript names the experience to the grid only when one is given", async () => {
  const { Builder } = await import("../client/src/session/build.js");
  const bodies = [];
  const agent = {
    on: () => () => {},
    region: { caps: { UpdateScriptTask: "https://sim.example/cap/UpdateScriptTask" } },
    caps: {
      llsd: async (url, body) => (bodies.push(body), { uploader: "https://sim.example/up" }),
      request: async () => ({ ok: true, status: 200, bytes: new TextEncoder().encode(toXML({ state: "complete", compiled: true })) }),
    },
  };
  const b = new Builder(agent);
  await b.saveTaskScript(null, BOX, NOTE, "default{}");
  assert.equal("experience" in bodies[0], false);
  await b.saveTaskScript(null, BOX, NOTE, "default{}", { experience: XP_QUEST });
  assert.deepEqual(bodies[1].experience, { __llsd: "uuid", v: XP_QUEST });
  await b.saveTaskScript(null, BOX, NOTE, "default{}", { experience: null });
  assert.deepEqual(bodies[2].experience, { __llsd: "uuid", v: "00000000-0000-0000-0000-000000000000" });
});

test("experience_create acquires the experience the grid offers and sets its profile", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const grid = experienceGrid(s.agent, { offer: true });
  assert.equal((await call(ctx, "experience_list")).data.canAcquire, true);
  // arguments are checked before anything is made
  assert.match((await call(ctx, "experience_create", { description: "No name" })).text, /"name" is required/);
  assert.match((await call(ctx, "experience_create", { name: "Rezzer", maturity: "wild" })).text, /general, moderate or adult/);
  assert.match((await call(ctx, "experience_create", { name: "Rezzer", group: "Nobody" })).text, /no group called/);
  assert.equal(grid.requests.some((q) => q.cap === "AgentExperiences" && q.method === "POST"), false);
  let r = await call(ctx, "experience_create", { name: "Rezzer", description: "Rezzes things", location: "here", private: true });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.created, true);
  assert.equal(r.data.id, XP_NEW);
  assert.equal(r.data.name, "Rezzer");
  assert.equal(r.data.private, true);
  assert.equal(r.data.location, "http://maps.secondlife.com/secondlife/Sandbox/10/20/30");
  assert.equal(r.data.owner, "Bot One");
  assert.match(s.tabs.get("local").lines.at(-1).text, /AI agent: made a new experience "Rezzer"/);
  // it is the account's now, to compile scripts for
  const list = (await call(ctx, "experience_list")).data;
  assert.deepEqual(list.owned.map((x) => x.name), ["Quest", "Rezzer"]);
  assert.equal(list.canAcquire, undefined);
  r = await call(ctx, "object_script", { object: BOX, name: "Rez", source: "default { state_entry() { } }", experience: "Rezzer" });
  assert.deepEqual(r.data.experience, { id: XP_NEW, name: "Rezzer" });
  // nothing more on offer: refused in words, nothing sent
  const posts = grid.requests.filter((q) => q.cap === "AgentExperiences" && q.method === "POST").length;
  r = await call(ctx, "experience_create", { name: "Second" });
  assert.equal(r.isError, true);
  assert.match(r.text, /offers Bot One no new experience: it owns "Quest" .*"Rezzer"/);
  assert.equal(grid.requests.filter((q) => q.cap === "AgentExperiences" && q.method === "POST").length, posts);
  // one in ten minutes
  const t = account({ mcp: true }, fakeAgent());
  const other = experienceGrid(t.agent, { offer: true });
  assert.match((await call({ ...context([t]), limit: (what) => what !== "experience-create" }, "experience_create", { name: "Again" })).text, /one new experience in ten minutes/);
  assert.equal(other.offer, true);
  // a profile the grid refuses: the experience exists, and the answer says which
  t.agent.experiences.update = async () => { throw new Error("HTTP 500"); };
  r = await call(context([t]), "experience_create", { name: "Half" });
  assert.match(r.text, new RegExp(`The experience was made \\(${XP_NEW}\\), but its profile was not saved: HTTP 500`));
});

test("a menu is walked: a touch returns its dialog, a button the dialog that follows", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const a = s.agent;
  const dialog = (message, buttons) => a.emit("script-dialog", { objectId: BOX, objectName: "Door", owner: "Jane", message, channel: -5, buttons });
  a.touch = () => setTimeout(() => dialog("Main menu", ["Lock", "Colour"]), 20);
  a.replyDialog = (d, i, label) => label === "Colour" && setTimeout(() => dialog("Which colour?", ["Red", "Blue"]), 20);
  const t = await call(ctx, "object_touch", { object: BOX });
  assert.equal(t.data.notices.length, 1);
  assert.equal(t.data.notices[0].text, "Main menu");
  const step = await call(ctx, "notice_answer", { notice: t.data.notices[0].id, button: "Colour" });
  assert.equal(step.data.next.length, 1);
  assert.deepEqual(step.data.next[0].buttons, ["Red", "Blue", "Ignore"]);
  // a button that brings nothing: the wait ends, with nothing next
  const end = await call(ctx, "notice_answer", { notice: step.data.next[0].id, button: "Red", wait: 0.1 });
  assert.deepEqual(end.data.next, []);
  assert.equal(end.data.waiting, 0);
  // notices can wait for one to arrive
  setTimeout(() => dialog("Later", ["OK"]), 20);
  const later = await call(ctx, "notices", { wait: 2 });
  assert.equal(later.data.notices[0].text, "Later");
  assert.equal((await call(ctx, "notices", { wait: 99 })).isError, true);
});

test("permission requests are notices; allowing a script to take L$ is left to the user", async () => {
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const a = s.agent;
  const answers = [];
  a.answerScriptQuestion = (q, questions) => answers.push(questions);
  const ask = (questions, more = {}) => a.emit("script-question", { taskId: BOX, itemId: "11111111-0000-0000-0000-00000000000a", objectName: "Dance ball", owner: "Jane Doe", questions, experienceId: null, ...more });
  ask(0x10 | 0x20);
  let n = (await call(ctx, "notices")).data.notices[0];
  assert.equal(n.kind, "permission");
  assert.deepEqual(n.permissions, ["animate your avatar", "attach to your avatar"]);
  assert.deepEqual(n.buttons, ["Allow", "Deny"]);
  await call(ctx, "notice_answer", { notice: n.id, button: "Allow" });
  assert.deepEqual(answers, [0x30]);
  // debit: only Deny can be pressed here
  ask(0x2);
  n = (await call(ctx, "notices")).data.notices[0];
  assert.deepEqual(n.userOnly, ["Allow"]);
  const no = await call(ctx, "notice_answer", { notice: n.id, button: "Allow" });
  assert.equal(no.isError, true);
  assert.match(no.text, /for the user/);
  assert.equal(s.notices.length, 1);
  await call(ctx, "notice_answer", { notice: n.id, button: "Deny" });
  assert.deepEqual(answers, [0x30, 0]);
  // an experience: named, allowed, refused or blocked
  const XPID = "99999999-0000-0000-0000-000000000009";
  const set = [];
  a.experiences = { get: async () => ({ public_id: XPID, name: "Dance Floor" }), setPermission: async (id, choice) => set.push([id, choice]) };
  ask(0x10 | 0x2000, { experienceId: XPID });
  await new Promise((r) => setTimeout(r, 10));
  n = (await call(ctx, "notices")).data.notices[0];
  assert.equal(n.kind, "experience");
  assert.equal(n.experience.name, "Dance Floor");
  assert.match(n.text, /"Dance Floor"/);
  assert.deepEqual(n.buttons, ["Allow", "Not now", "Block experience"]);
  await call(ctx, "notice_answer", { notice: n.id, button: "Block experience" });
  assert.deepEqual(answers, [0x30, 0, 0]);
  assert.deepEqual(set, [[XPID, "block"]]);
});

test("avatar_shape reads the shape sliders out of an avatar's appearance", async () => {
  const fs = await import("node:fs");
  const { ShapeTable } = await import("../client/src/avatar/shape.js");
  const table = new ShapeTable(JSON.parse(fs.readFileSync(new URL("../server/data/character/visual_params.json", import.meta.url), "utf8")));
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  ctx.viewer.shapeTable = () => table;
  const a = s.agent;
  const bytes = table.transmitted.map(() => 0);
  const at = (id) => table.transmitted.indexOf(id);
  bytes[at(33)] = 255; // Height
  bytes[at(80)] = 255; // male
  a.appearances = new Map([[a.agentId, { params: bytes, hover: 0.1 }], [OTHER, { params: bytes.map(() => 128), hover: 0 }]]);
  let r = await call(ctx, "avatar_shape");
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.sex, "male");
  assert.equal(r.data.hoverHeight, 0.1);
  const height = r.data.sliders.body.find((x) => x.name === "Height");
  assert.deepEqual({ label: height.label, value: height.value, ends: height.ends }, { label: "Height", value: 100, ends: ["Short", "Tall"] });
  assert.equal(r.data.other, undefined);
  // one group, of someone else, by UUID; with the rest of the parameters
  r = await call(ctx, "avatar_shape", { avatar: OTHER, group: "legs", all: true });
  assert.deepEqual(Object.keys(r.data.sliders), ["legs"]);
  assert.ok(r.data.sliders.legs.every((x) => x.value === 50));
  assert.equal(r.data.sex, "male");
  assert.ok(r.data.other.length > 50);
  // someone whose appearance has not come, and a group that does not exist
  r = await call(ctx, "avatar_shape", { avatar: "cccccccc-0000-0000-0000-00000000000c" });
  assert.equal(r.isError, true);
  assert.match(r.text, /has not sent/);
  assert.equal((await call(ctx, "avatar_shape", { group: "wings" })).isError, true);
});

test("shape_create makes a shape from slider values and can put it on", async () => {
  const fs = await import("node:fs");
  const { ShapeTable } = await import("../client/src/avatar/shape.js");
  const { parseWearable } = await import("../client/src/session/asset-text.js");
  const table = new ShapeTable(JSON.parse(fs.readFileSync(new URL("../server/data/character/visual_params.json", import.meta.url), "utf8")));
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  ctx.viewer.shapeTable = () => table;
  const a = s.agent;
  const uploads = [];
  a.transfers.uploadAsset = async (region, type, bytes) => (uploads.push({ type, text: new TextDecoder().decode(bytes) }), { transactionId: "77777777-0000-0000-0000-000000000007" });
  const worn = [];
  a.inventory.wear = async (items) => worn.push(...items.map((it) => it.id));
  const bytes = table.transmitted.map(() => 128);
  bytes[table.transmitted.indexOf(80)] = 0; // female
  a.appearances = new Map([[a.agentId, { params: bytes, hover: 0 }]]);
  // what avatar_shape returns goes straight back in, with one slider changed by name
  const read = await call(ctx, "avatar_shape");
  const sliders = read.data.sliders;
  sliders.body.find((x) => x.name === "Height").value = 100;
  let r = await call(ctx, "shape_create", { name: "Tall me", sliders, wear: true });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.worn, true);
  assert.equal(r.data.sex, "female");
  assert.deepEqual(worn, [r.data.item]);
  assert.equal(uploads[0].type, 13);
  const w = parseWearable(uploads[0].text);
  assert.equal(w.name, "Tall me");
  assert.equal(w.type, 0);
  const height = table.byId.get(33)[0];
  assert.ok(Math.abs(w.params.get(33) - height.max) < 0.001);
  assert.equal(w.params.get(80), 0);
  const made = a.calls.find((c) => c[0] === "createItem")[1];
  assert.deepEqual({ type: made.type, invType: made.invType, folder: made.folder, transactionId: made.transactionId }, { type: 13, invType: 18, folder: "folder-13", transactionId: "77777777-0000-0000-0000-000000000007" });
  // a plain object by label, from the defaults, as a man; not worn
  r = await call(ctx, "shape_create", { name: "Short man", sliders: { Height: 0, 34: 50 }, sex: "male", base: "default" });
  assert.equal(r.data.worn, false);
  assert.equal(r.data.slidersSet, 2);
  const m = parseWearable(uploads[1].text);
  assert.ok(Math.abs(m.params.get(33) - height.min) < 0.001);
  assert.equal(m.params.get(80), 1);
  assert.equal(worn.length, 1);
  // what cannot be: an unknown slider, a value out of range, a label several sliders share
  for (const bad of [{ sliders: { Wingspan: 5 } }, { sliders: { Height: 140 } }, { sliders: 5 }, { sex: "other" }]) {
    const no = await call(ctx, "shape_create", { name: "X", ...bad });
    assert.equal(no.isError, true, JSON.stringify(bad));
  }
  const { shapeParams } = await import("../client/src/session/shape-wearable.js");
  const byLabel = new Map();
  for (const sp of shapeParams(table).filter((x) => x.sex !== "male")) byLabel.set(sp.label, (byLabel.get(sp.label) || 0) + 1);
  const shared = [...byLabel].find(([, n]) => n > 1)?.[0];
  if (shared) {
    const no = await call(ctx, "shape_create", { name: "X", sliders: { [shared]: 50 } });
    assert.equal(no.isError, true);
    assert.match(no.text, /use the id/);
  }
  assert.equal(uploads.length, 2);
});

test("tattoo_create, tattoo_get and tattoo_edit make, read and change a tattoo", async () => {
  const { parseWearable } = await import("../client/src/session/asset-text.js");
  const TEX_A = "aaaaaaaa-1111-0000-0000-000000000001";
  const TEX_B = "bbbbbbbb-1111-0000-0000-000000000002";
  const NONE = "c228d1cf-4b5d-4ba8-84f4-899a0796aa97";
  const s = account({ mcp: true }, fakeAgent());
  const ctx = context([s]);
  const a = s.agent;
  const inv = a.inventory;
  // the grid: uploads are kept by asset id, and an item's asset is what was saved into it last
  const assets = new Map();
  const uploads = [];
  a.transfers.uploadAsset = async (region, type, bytes) => {
    const n = uploads.push({ type, text: new TextDecoder().decode(bytes) });
    const up = { transactionId: `77777777-0000-0000-0000-00000000000${n}`, assetId: `88888888-0000-0000-0000-00000000000${n}` };
    assets.set(up.transactionId, uploads[n - 1].text);
    assets.set(up.assetId, uploads[n - 1].text);
    return up;
  };
  a.transfers.fetchItemAsset = async (it) => new TextEncoder().encode(assets.get(it.assetId));
  const made = inv.createItem;
  inv.createItem = async (o) => Object.assign(await made(o), { flags: o.wearableType, assetId: o.transactionId, creator: a.agentId, desc: o.description });
  inv.updateItem = async (it, o) => {
    a.calls.push(["updateItem", it.id, o]);
    if (o.name !== undefined) it.name = o.name;
    if (o.description !== undefined) it.desc = o.description;
    it.assetId = o.assetId;
    return it;
  };
  const worn = new Set();
  inv.ensureCof = async () => {};
  inv.isWorn = (it) => worn.has(it.id);
  inv.cofLinksTo = (pred) => [...worn].map((id) => ({ assetId: id })).filter((l) => pred(l, inv.items.get(l.assetId)));
  inv.wear = async (items, opts) => (a.calls.push(["wear", items.map((it) => it.id), opts]), items.forEach((it) => worn.add(it.id)), { want: items.map((it) => it.id) });
  inv.takeOff = async (items) => (a.calls.push(["takeOff", items.map((it) => it.id)]), items.forEach((it) => worn.delete(it.id)));
  inv.rewear = async (it) => (a.calls.push(["rewear", it.id]), true);

  // a new tattoo with a texture on the lower body, worn at once
  let r = await call(ctx, "tattoo_create", { name: "Rose", lower: TEX_A.toUpperCase(), wear: true });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual({ lower: r.data.lower, upper: r.data.upper, head: r.data.head, color: r.data.color, worn: r.data.worn }, { lower: TEX_A, upper: null, head: null, color: [1, 1, 1], worn: true });
  const id = r.data.item;
  assert.equal(uploads[0].type, 5);
  let w = parseWearable(uploads[0].text);
  assert.deepEqual([w.name, w.type, w.textures.get(26), w.textures.get(27), w.textures.get(28)], ["Rose", 14, NONE, NONE, TEX_A]);
  assert.deepEqual([1071, 1072, 1073].map((p) => w.params.get(p)), [1, 1, 1]);
  const item = a.calls.find((c) => c[0] === "createItem")[1];
  assert.deepEqual({ type: item.type, invType: item.invType, wearableType: item.wearableType, folder: item.folder }, { type: 5, invType: 18, wearableType: 14, folder: "folder-5" });
  assert.deepEqual(a.calls.find((c) => c[0] === "wear").slice(1), [[id], { replace: false }]);

  // read it; without an item, the tattoos worn
  r = await call(ctx, "tattoo_get", { item: id });
  assert.deepEqual({ tattoo: r.data.tattoo, lower: r.data.lower, worn: r.data.worn }, { tattoo: "Rose", lower: TEX_A, worn: true });
  r = await call(ctx, "tattoo_get");
  assert.deepEqual(r.data.worn.map((x) => [x.id, x.wearable]), [[id, "tattoo"]]);

  // change it while worn: what is not given stays, and the outfit is rebaked
  r = await call(ctx, "tattoo_edit", { item: id, upper: TEX_B, color: [1, 0.5, 0], name: "Red rose" });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual({ tattoo: r.data.tattoo, lower: r.data.lower, upper: r.data.upper, color: r.data.color, saved: r.data.saved, rebaked: r.data.rebaked }, { tattoo: "Red rose", lower: TEX_A, upper: TEX_B, color: [1, 0.5, 0], saved: true, rebaked: true });
  w = parseWearable(uploads[1].text);
  assert.deepEqual([w.name, w.textures.get(27), w.textures.get(28), w.params.get(1072)], ["Red rose", TEX_B, TEX_A, 0.5]);
  const saved = a.calls.find((c) => c[0] === "updateItem");
  assert.deepEqual([saved[1], saved[2].transactionId, saved[2].name], [id, "77777777-0000-0000-0000-000000000002", "Red rose"]);
  assert.equal(a.calls.filter((c) => c[0] === "rewear").length, 1);

  // empty a part and take it off; then only put it on again: nothing is saved
  r = await call(ctx, "tattoo_edit", { item: id, lower: "none", wear: false });
  assert.deepEqual({ lower: r.data.lower, worn: r.data.worn }, { lower: null, worn: false });
  assert.equal(parseWearable(uploads[2].text).textures.get(28), NONE);
  r = await call(ctx, "tattoo_edit", { item: id, wear: true, replace: true });
  assert.deepEqual({ saved: r.data.saved, worn: r.data.worn }, { saved: false, worn: true });
  assert.equal(uploads.length, 3);
  assert.deepEqual(a.calls.filter((c) => c[0] === "wear")[1].slice(1), [[id], { replace: true }]);

  // a texture item of the inventory stands for its texture
  const TEX_ITEM = "cccccccc-1111-0000-0000-000000000003";
  inv.items.set(TEX_ITEM, { id: TEX_ITEM, name: "Ink", type: 0, invType: 0, assetId: TEX_B, ownerMask: 0x7fffffff });
  r = await call(ctx, "tattoo_edit", { item: id, head: TEX_ITEM });
  assert.equal(r.data.head, TEX_B);

  // someone else's tattoo without modify: read without its texture ids, not changed
  const LOCKED = "dddddddd-1111-0000-0000-000000000004";
  inv.items.set(LOCKED, { id: LOCKED, name: "Bought", type: 5, invType: 18, flags: 14, assetId: "88888888-0000-0000-0000-000000000001", owner: a.agentId, creator: OTHER, ownerMask: 0x8000 });
  r = await call(ctx, "tattoo_get", { item: LOCKED });
  assert.equal(r.data.lower, "set");
  assert.match(r.data.texturesNote, /not given/);
  r = await call(ctx, "tattoo_edit", { item: LOCKED, color: [0, 0, 0] });
  assert.equal(r.isError, true);
  assert.match(r.text, /may not modify/);

  // what cannot be
  for (const bad of [{ item: NOTE, color: [1, 1, 1] }, { item: id }, { item: id, lower: "rose.png" }, { item: id, color: [2, 0, 0] }, { item: id, head: NOTE }, { item: id, name: "a|b" }]) {
    const no = await call(ctx, "tattoo_edit", bad);
    assert.equal(no.isError, true, JSON.stringify(bad));
  }
  assert.equal((await call(ctx, "tattoo_create", { name: " " })).isError, true);
});

// ---------------------------------------------------------------------------
// speech: a text spoken by a Grok voice, as sounds (speech_create)
// ---------------------------------------------------------------------------
/** A context with a fake xAI: every piece of text is `seconds(text)` of tone. `key` "" is a viewer without a key. */
function speechContext(s, { key = "xai-test", seconds = () => 2, answer = null } = {}) {
  const ctx = context([s]);
  const asked = [];
  const fetch = async (url, init) => {
    asked.push({ url, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    if (answer) return answer(url);
    if (url.endsWith("/tts/voices")) return Response.json({ voices: [{ voice_id: "Nova", name: "Nova", language: "nb", gender: "female" }, { voice_id: "leo", name: "Leo", language: "en" }] });
    return new Response(Buffer.from(JSON.parse(init.body).text), { headers: { "content-type": "audio/mpeg" } });
  };
  ctx.viewer.speechAi = async () => ({ apiKey: key, baseUrl: "https://api.x.ai/v1", fetch });
  ctx.files = new Files({ base: () => "http://127.0.0.1:8082/mcp/file/r" });
  ctx.speechOptions = { decode: async (mp3) => new Float32Array(Math.round(seconds(Buffer.from(mp3).toString()) * 44100)).map((_, i) => 0.4 * Math.sin(i / 20)) };
  return { ctx, asked };
}

test("speech_create: refused without an xAI key; the voices, actions and settings are listed either way", async () => {
  const { forgetSpeech } = await import("../client/src/mcp/speech.js");
  forgetSpeech();
  const s = account({ mcp: true }, soundAgent());
  const none = speechContext(s, { key: "" });
  const no = await call(none.ctx, "speech_create", { text: "Hello there" });
  assert.equal(no.isError, true);
  assert.match(no.text, /no xAI API key for Bot One.*shared AI settings/);
  let list = await call(none.ctx, "speech_create", {});
  assert.equal(list.data.key, false);
  assert.match(list.data.note, /no xAI API key/);
  assert.equal(list.data.voices.length, 28);
  assert.deepEqual(list.data.voices[0], { id: "eve", name: "Eve", locale: "en", suggested: true });
  assert.equal(list.data.actions.length, 26);
  assert.deepEqual(list.data.actions.find((x) => x.name === "Whisper"), { write: "<whisper>words</whisper>", name: "Whisper", group: "Volume" });
  assert.deepEqual(Object.keys(list.data.settings.pace), ["steady", "slowFaster", "fastSlower"]);
  assert.equal(none.asked.length, 0);
  assert.equal(s.agent.calls.some((c) => c[0] === "upload"), false);
  // a context that knows nothing of keys (no speechAi) is one without a key
  delete none.ctx.viewer.speechAi;
  assert.match((await call(none.ctx, "speech_create", { text: "Hello" })).text, /no xAI API key/);

  // with a key the voices are the ones xAI lists, the suggested first
  const { ctx, asked } = speechContext(s);
  list = await call(ctx, "speech_create", {});
  assert.equal(list.data.key, true);
  assert.deepEqual(list.data.voices, [{ id: "leo", name: "Leo", locale: "en", suggested: true }, { id: "nova", name: "Nova", locale: "nb", gender: "female" }]);
  assert.deepEqual([asked[0].url, asked[0].auth], ["https://api.x.ai/v1/tts/voices", "Bearer xai-test"]);
  // a key xAI turns away: the known voices, and why
  const bad = speechContext(s, { answer: () => Response.json({ error: "Incorrect API key" }, { status: 401 }) });
  list = await call(bad.ctx, "speech_create", {});
  assert.match(list.data.note, /Grok: Incorrect API key/);
  assert.equal(list.data.voices.length, 28);
  const refused = await call(bad.ctx, "speech_create", { text: "Hello" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^Grok: Incorrect API key$/);
});

test("speech_create: the text is cleaned, spoken by the voice asked for and uploaded as a sound", async () => {
  const { forgetSpeech } = await import("../client/src/mcp/speech.js");
  const { oggVorbisInfo } = await import("../client/src/mcp/sound.js");
  forgetSpeech();
  const s = account({ mcp: true }, soundAgent());
  s.agent.benefits = { sound_upload_cost: 10 };
  const { ctx, asked } = speechContext(s);
  // a preview speaks nothing
  const pre = await call(ctx, "speech_create", { text: "*waves* Hello! (laughs) See https://x.y/z", preview: true });
  assert.deepEqual(pre.data.sent, [{ text: "Hello! [laugh] See", speed: 1 }]);
  assert.equal(asked.length, 0);

  const r = await call(ctx, "speech_create", { text: "*waves* Hello! (laughs) It costs $5", name: "Greeting", voice: "Luna", rate: 20 });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.speech, "Luna, rate +20%");
  assert.equal(r.data.seconds, 2);
  assert.deepEqual(r.data.sounds, [{ name: "Greeting", assetId: "ffffffff-0000-0000-0000-000000000006", itemId: "ffffffff-0000-0000-0000-000000000007", seconds: 2, fee: "L$10" }]);
  assert.match(r.data.use, /llPlaySound\("ffffffff-0000-0000-0000-000000000006", 1\.0\)/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, "https://api.x.ai/v1/tts");
  assert.equal(asked[0].auth, "Bearer xai-test");
  assert.deepEqual(asked[0].body, { text: "Hello! [laugh] It costs $5", voice_id: "luna", language: "auto", speed: 1.2, text_normalization: false, output_format: { codec: "mp3", sample_rate: 24000, bit_rate: 128000 } });
  const [, cap, body, bytes] = s.agent.calls.find((c) => c[0] === "upload");
  assert.equal(cap, "NewFileAgentInventory");
  assert.deepEqual([body.asset_type, body.name, body.folder_id.v, body.expected_upload_cost.v], ["sound", "Greeting", "sounds", 10]);
  assert.match(body.description, /^Speech \(Luna, rate \+20%\) made by an AI agent/);
  const ogg = oggVorbisInfo(bytes);
  assert.deepEqual([ogg.channels, ogg.rate], [1, 44100]);
  assert.ok(Math.abs(ogg.duration - 2) < 0.01, `${ogg.duration}`);

  // variable speed: one request for each stretch; a higher pitch is made by playing it faster, and asked for slower
  const two = await call(ctx, "speech_create", { text: "It costs $5... really", pace: "slowFaster", pitch: 4, natural: false });
  assert.equal(two.isError, undefined, two.text);
  assert.deepEqual(two.data.sent, [{ text: "It costs $5...", speed: 0.7 }, { text: "really", speed: 0.873 }]);
  assert.deepEqual(asked.slice(1).map((x) => [x.body.text, x.body.speed, x.body.text_normalization]), [["It costs $5...", 0.7, true], ["really", 0.873, true]]);
  assert.ok(Math.abs(two.data.seconds - 4 / 2 ** (4 / 12)) < 0.02, `${two.data.seconds}`);
  assert.equal(two.data.sounds[0].name, "Speech");

  // what cannot be: nothing to say, settings out of range, an account that is not logged in
  assert.match((await call(ctx, "speech_create", { text: "*smiles*" })).text, /nothing to speak/);
  assert.match((await call(ctx, "speech_create", { text: "Hi", rate: 80 })).text, /rate is .*-30 to 50/);
  assert.match((await call(ctx, "speech_create", { text: "Hi", pace: "wobbly" })).text, /pace is one of/);
  assert.match((await call(ctx, "speech_create", { text: "x".repeat(6001) })).text, /at most 6000/);
  assert.equal(asked.length, 3);
});

test("speech_create: speech longer than a sound holds is refused, or with split uploaded as several, spoken once", async () => {
  const { forgetSpeech } = await import("../client/src/mcp/speech.js");
  forgetSpeech();
  const s = account({ mcp: true }, soundAgent());
  s.agent.benefits = { sound_upload_cost: 10 };
  const { ctx, asked } = speechContext(s, { seconds: () => 35 });
  const no = await call(ctx, "speech_create", { text: "A long story", name: "Story" });
  assert.equal(no.isError, true);
  assert.match(no.text, /35 seconds long.*at most 30.*split: true to upload it as 2 sounds \(L\$10 each, L\$20 in all\)/);
  assert.equal(s.agent.calls.some((c) => c[0] === "upload"), false);
  // too little L$ for all of it: nothing goes up
  s.balance = 15;
  assert.match((await call(ctx, "speech_create", { text: "A long story", name: "Story", split: true })).text, /costs L\$20 in all and Bot One has L\$15/);
  assert.equal(s.agent.calls.some((c) => c[0] === "upload"), false);
  s.balance = 500;
  const r = await call(ctx, "speech_create", { text: "A long story", name: "Story", split: true });
  assert.equal(r.isError, undefined, r.text);
  assert.deepEqual(r.data.sounds.map((x) => x.name), ["Story 1", "Story 2"]);
  assert.ok(r.data.sounds.every((x) => x.seconds <= 30));
  assert.ok(Math.abs(r.data.sounds[0].seconds + r.data.sounds[1].seconds - 35) < 0.02);
  assert.match(r.data.use, /2 sounds, in order/);
  assert.deepEqual(s.agent.calls.filter((c) => c[0] === "upload").map((c) => c[2].name), ["Story 1", "Story 2"]);
  // the three calls had it spoken once
  assert.equal(asked.length, 1);
});

test("speech_create output file and inline: the speech goes back to the agent, of any length, and nothing is uploaded", async () => {
  const { forgetSpeech } = await import("../client/src/mcp/speech.js");
  const { decodeWav, oggVorbisInfo } = await import("../client/src/mcp/sound.js");
  const { McpService } = await import("../client/src/mcp/bridge.js");
  forgetSpeech();
  // (not logged in: there is nothing to upload)
  const s = account({ mcp: true });
  const { ctx, asked } = speechContext(s, { seconds: () => 35 });
  const r = await call(ctx, "speech_create", { text: "A long story", name: "My story!", output: "file" });
  assert.equal(r.isError, undefined, r.text);
  assert.equal(r.data.seconds, 35);
  assert.equal(r.data.sounds, undefined);
  assert.match(r.data.file.url, /^http:\/\/127\.0\.0\.1:8082\/mcp\/file\/r\/[0-9a-f]{48}$/);
  assert.deepEqual([r.data.file.name, r.data.file.method, r.data.file.expiresInSeconds], ["My story.wav", "GET", 1800]);
  assert.match(r.data.how, /curl -sS -o "My story\.wav" "http/);
  assert.match(r.data.next, /upload_begin/);
  const kept = ctx.files.get(r.data.file.url.split("/").at(-1));
  assert.equal(kept.type, "audio/wav");
  assert.equal(kept.bytes.length, r.data.file.bytes);
  const pcm = decodeWav(kept.bytes);
  assert.deepEqual([pcm.channels.length, pcm.rate, pcm.channels[0].length], [1, 44100, 35 * 44100]);
  assert.equal(ctx.files.get("0".repeat(48)), null);

  // inline: an Ogg Vorbis file as upload_inline takes it; the same speech is not spoken again
  const inl = await call(ctx, "speech_create", { text: "A long story", output: "inline" });
  assert.equal(inl.isError, undefined, inl.text);
  const ogg = oggVorbisInfo(Buffer.from(inl.data.base64, "base64"));
  assert.deepEqual([ogg.channels, ogg.rate, Math.round(ogg.duration)], [1, 44100, 35]);
  assert.equal(inl.data.bytes, Buffer.from(inl.data.base64, "base64").length);
  assert.equal(asked.length, 1);
  const long = speechContext(s, { seconds: () => 61 });
  assert.match((await call(long.ctx, "speech_create", { text: "An even longer story", output: "inline" })).text, /61 seconds long; at most 60 can be given inline/);
  assert.match((await call(ctx, "speech_create", { text: "Hi", output: "tape" })).text, /output is one of: sound, file, inline/);
  // uploading still wants the account logged in
  assert.match((await call(ctx, "speech_create", { text: "Hi" })).text, /not logged in/);

  // the page answers a request for the file with its bytes, and one for a file it does not have with 404
  globalThis.location ??= { origin: "http://relay.test" };
  const svc = new McpService({ viewer: ctx.viewer, settings: { mcpToken: "jmv_" + "c".repeat(40) }, saveSettings() {} });
  const put = svc.files.put(Uint8Array.from([1, 2, 3]), "audio/wav", "x.wav");
  const got = await svc.handle({ kind: "file", file: put.url.split("/").at(-1) });
  assert.deepEqual([got.status, got.contentType, [...got.bytes]], [200, "audio/wav", [1, 2, 3]]);
  assert.equal((await svc.handle({ kind: "file", file: "f".repeat(48) })).status, 404);
});
