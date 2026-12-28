// A tiny fake grid for end-to-end testing without Second Life credentials:
// XML-RPC login, a seed capability, an event queue, and a UDP "simulator"
// that completes the handshake, sends terrain, a few objects, an avatar and chat.
// Run: node test/mock-grid.js  (then log in with grid "custom", login URI http://127.0.0.1:9100/)
// The relay must run with ALLOW_PRIVATE_NETWORKS=true to reach 127.0.0.1.
import http from "node:http";
import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTemplate } from "../client/src/net/template.js";
import { MessageCodec, stringToBytes, bytesToString } from "../client/src/net/codec.js";
import { toXML } from "../client/src/net/llsd.js";
import { encodeAnim } from "./anim-encode.js";
import { encodeMesh, translation } from "./mesh-encode.js";

// ObjectUpdateCompressed record, written field by field in the order the
// desktop viewer reads it (LLViewerObject / LLVOVolume): id, local id, pcode,
// state, CRC, material, click action, scale, position, rotation, flags, owner,
// [parent], [text + colour], extra params, volume (path then profile), TE.
function compressedObject(id, props) {
  const out = [];
  const u8 = (v) => out.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const u32 = (v) => { u16(v & 0xffff); u16((v >>> 16) & 0xffff); };
  const f32 = (v) => out.push(...new Uint8Array(new Float32Array([v]).buffer));
  const uuid = (u) => { const h = u.replace(/-/g, ""); for (let i = 0; i < 16; i++) u8(parseInt(h.substr(i * 2, 2), 16)); };
  const cstr = (t) => { for (const b of Buffer.from(t)) u8(b); u8(0); };
  uuid(props.fullId); u32(id); u8(props.pcode ?? 9); u8(props.state || 0);
  u32(1); u8(3); u8(0);
  for (const v of props.scale || [1, 1, 1]) f32(v);
  for (const v of props.pos) f32(v);
  for (const v of props.rot || [0, 0, 0]) f32(v);
  let flags = 0;
  if (props.parent) flags |= 0x20;
  if (props.text) flags |= 0x04;
  u32(flags);
  uuid(props.owner || AGENT);
  if (props.parent) u32(props.parent);
  if (props.text) { cstr(props.text); u8(255); u8(255); u8(255); u8(0); }
  // extra params as Second Life sends them for mesh: PARAMS_MESH (0x60) = mesh asset id + type 5, plus an "extended mesh" (0x70) entry
  const params = [];
  if (props.mesh) {
    const d = []; const h = props.mesh.replace(/-/g, ""); for (let i = 0; i < 16; i++) d.push(parseInt(h.substr(i * 2, 2), 16)); d.push(5);
    params.push([0x60, d], [0x70, [0, 0, 0, 0]]);
  }
  u8(params.length);
  for (const [t, d] of params) { u16(t); u32(d.length); for (const b of d) u8(b); }
  // path params, then profile params
  const v = props.volume;
  u8(v.pathCurve); u16(0); u16(0); u8(v.scaleX ?? 100); u8(v.scaleY ?? 100); u8(0); u8(0); u8(0); u8(0); u8(0); u8(0); u8(0); u8(0); u8(0);
  u8(v.profileCurve); u16(0); u16(0); u16(v.hollow ?? 0);
  const te = props.te || te0(props.color || [200, 200, 200], props.texture);
  u32(te.length); for (const b of te) u8(b);
  return Uint8Array.from(out);
}

// A mesh "sofa": seat + back, so a correct render is clearly not a prim
const SOFA_MESH_ID = "a0000000-0000-4000-8000-0000000000f1";
function sofaMesh() {
  const box = (x0, x1, y0, y1, z0, z1, base) => ({
    P: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    T: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].map((t) => t.map((i) => i + base)),
  });
  const seat = box(-0.5, 0.5, -0.5, 0.2, -0.5, 0.0, 0), back = box(-0.5, 0.5, 0.2, 0.5, -0.5, 0.5, 8);
  const P = [...seat.P, ...back.P];
  return encodeMesh([{ positions: P, triangles: [...seat.T, ...back.T], uvs: P.map((p) => [p[0] + 0.5, p[2] + 0.5]) }]);
}

// A rigged "breastplate" for Ada: textured with the Bakes-on-Mesh upper-body
// placeholder, rigged to mChest, and carrying a joint override that lifts mNeck.
const MESH_ID = "a0000000-0000-4000-8000-0000000000e1";
const BOM_UPPER = "ae2de45c-d252-50b8-5c6e-19f39ce79317";
const CHEST = [-0.015, 0, 1.356];
function plateMesh() {
  const x0 = 0.06, x1 = 0.16, y0 = -0.15, y1 = 0.15, z0 = 1.2, z1 = 1.5;
  const P = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const T = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return encodeMesh([{ positions: P, triangles: T, uvs: P.map((p) => [(p[1] - y0) / (y1 - y0), (p[2] - z0) / (z1 - z0)]), weights: P.map(() => [[0, 1]]) }], {
    jointNames: ["mChest", "mNeck"],
    inverseBind: [translation(-CHEST[0], -CHEST[1], -CHEST[2]), translation(0.025, 0, -1.607)],
    bindShape: translation(0, 0, 0),
    altInverseBind: [translation(-0.015, 0, 0.205), translation(-0.01, 0, 0.251 + 0.12)],
  });
}

// Two generated animations: an idle (arms down, gentle sway) and a wave
const ANIM_IDLE = "a0000000-0000-4000-8000-0000000000a1";
const ANIM_WAVE = "a0000000-0000-4000-8000-0000000000a2";
const axisQ = (x, y, z, deg) => { const h = (deg * Math.PI) / 360; return [x * Math.sin(h), y * Math.sin(h), z * Math.sin(h), Math.cos(h)]; };
const ANIMS = {
  [ANIM_IDLE]: encodeAnim({ priority: 1, duration: 4, joints: [
    { name: "mShoulderLeft", rot: [{ t: 0, q: axisQ(1, 0, 0, -78) }, { t: 2, q: axisQ(1, 0, 0, -72) }, { t: 4, q: axisQ(1, 0, 0, -78) }] },
    { name: "mShoulderRight", rot: [{ t: 0, q: axisQ(1, 0, 0, 78) }, { t: 2, q: axisQ(1, 0, 0, 72) }, { t: 4, q: axisQ(1, 0, 0, 78) }] },
    { name: "mTorso", rot: [{ t: 0, q: axisQ(0, 0, 1, -4) }, { t: 2, q: axisQ(0, 0, 1, 4) }, { t: 4, q: axisQ(0, 0, 1, -4) }] },
  ] }),
  [ANIM_WAVE]: encodeAnim({ priority: 3, duration: 1, handPose: 3, joints: [
    { name: "mShoulderRight", rot: [{ t: 0, q: axisQ(1, 0, 0, -20) }, { t: 1, q: axisQ(1, 0, 0, -20) }] },
    { name: "mElbowRight", rot: [{ t: 0, q: axisQ(0, 1, 0, -100) }, { t: 0.5, q: axisQ(0, 1, 0, -60) }, { t: 1, q: axisQ(0, 1, 0, -100) }] },
    { name: "mShoulderLeft", rot: [{ t: 0, q: axisQ(1, 0, 0, -78) }, { t: 1, q: axisQ(1, 0, 0, -78) }] },
  ] }),
};

const HTTP_PORT = Number(process.env.MOCK_HTTP_PORT || 9100);
const UDP_PORT = Number(process.env.MOCK_UDP_PORT || 9101);
const AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION = "bbbbbbbb-0000-4000-8000-000000000002";
const CIRCUIT = 424242;
const REGION_X = 1000 * 256, REGION_Y = 1000 * 256;
const HANDLE = (BigInt(REGION_X) << 32n) | BigInt(REGION_Y);

const tpl = parseTemplate(fs.readFileSync(new URL("../server/data/message_template.msg", import.meta.url), "utf8"));
const codec = new MessageCodec(tpl);
const log = (...a) => console.log("[mock]", ...a);
export const seen = [];

// ---------------- HTTP: login, seed, event queue ----------------
const loginXml = () => `<?xml version="1.0"?><methodResponse><params><param><value><struct>
<member><name>login</name><value><string>true</string></value></member>
<member><name>agent_id</name><value><string>${AGENT}</string></value></member>
<member><name>session_id</name><value><string>${SESSION}</string></value></member>
<member><name>secure_session_id</name><value><string>${SESSION}</string></value></member>
<member><name>circuit_code</name><value><int>${CIRCUIT}</int></value></member>
<member><name>sim_ip</name><value><string>127.0.0.1</string></value></member>
<member><name>sim_port</name><value><int>${UDP_PORT}</int></value></member>
<member><name>region_x</name><value><int>${REGION_X}</int></value></member>
<member><name>region_y</name><value><int>${REGION_Y}</int></value></member>
<member><name>seed_capability</name><value><string>http://127.0.0.1:${HTTP_PORT}/seed</string></value></member>
<member><name>first_name</name><value><string>"Test"</string></value></member>
<member><name>last_name</name><value><string>Resident</string></value></member>
<member><name>look_at</name><value><string>[r1,r0,r0]</string></value></member>
<member><name>message</name><value><string>Welcome to the mock grid</string></value></member>
<member><name>inventory-root</name><value><array><data><value><struct><member><name>folder_id</name><value><string>${INV.root}</string></value></member></struct></value></data></array></value></member>
<member><name>inventory-skeleton</name><value><array><data>${INV_FOLDERS.map((f) => `<value><struct><member><name>folder_id</name><value><string>${f.id}</string></value></member><member><name>parent_id</name><value><string>${f.parent}</string></value></member><member><name>name</name><value><string>${f.name}</string></value></member><member><name>type_default</name><value><int>${f.type}</int></value></member><member><name>version</name><value><int>1</int></value></member></struct></value>`).join("")}</data></array></value></member>
<member><name>buddy-list</name><value><array><data><value><struct><member><name>buddy_id</name><value><string>cccccccc-0000-4000-8000-000000000003</string></value></member><member><name>buddy_rights_given</name><value><int>1</int></value></member><member><name>buddy_rights_has</name><value><int>1</int></value></member></struct></value></data></array></value></member>
</struct></value></param></params></methodResponse>`;

// ---------------- Inventory ----------------
const INV = {
  root: "f0000000-0000-4000-8000-000000000001",
  clothing: "f0000000-0000-4000-8000-000000000002",
  objects: "f0000000-0000-4000-8000-000000000003",
  landmarks: "f0000000-0000-4000-8000-000000000004",
  trash: "f0000000-0000-4000-8000-000000000005",
  cof: "f0000000-0000-4000-8000-000000000006",
  outfits: "f0000000-0000-4000-8000-000000000007",
  party: "f0000000-0000-4000-8000-000000000008",
};
const INV_FOLDERS = [
  { id: INV.root, parent: "00000000-0000-0000-0000-000000000000", name: "My Inventory", type: 8 },
  { id: INV.clothing, parent: INV.root, name: "Clothing", type: 5 },
  { id: INV.objects, parent: INV.root, name: "Objects", type: 6 },
  { id: INV.landmarks, parent: INV.root, name: "Landmarks", type: 3 },
  { id: INV.trash, parent: INV.root, name: "Trash", type: 14 },
  { id: INV.cof, parent: INV.root, name: "Current Outfit", type: 46 },
  { id: INV.outfits, parent: INV.root, name: "My Outfits", type: 48 },
  { id: INV.party, parent: INV.outfits, name: "Party look", type: 47 },
];
const perm = (all = true) => ({ owner_id: AGENT, creator_id: AGENT, group_id: "00000000-0000-0000-0000-000000000000", base_mask: all ? 0x7fffffff : 0x8000, owner_mask: all ? 0x7fffffff : 0x8000, group_mask: 0, everyone_mask: 0, next_owner_mask: 0x82000, is_owner_group: false });
const item = (n, parent, name, type, invType, flags = 0) => ({ item_id: `e0000000-0000-4000-8000-${String(n).padStart(12, "0")}`, parent_id: parent, name, desc: "", type, inv_type: invType, flags, asset_id: `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`, created_at: Math.floor(Date.now() / 1000) - n * 3600, permissions: perm(n !== 5), sale_info: { sale_type: 0, sale_price: 10 } });
const INV_ITEMS = [
  item(1, INV.clothing, "Blue Shirt", 5, 18, 4),
  item(2, INV.clothing, "Jeans", 5, 18, 5),
  item(3, INV.clothing, "Default Shape", 13, 18, 0),
  item(4, INV.objects, "Party Hat", 6, 17),
  item(5, INV.objects, "Sofa (no copy)", 6, 6),
  item(6, INV.landmarks, "Mock Region Plaza", 3, 3),
  item(7, INV.party, "Sparkly Dress", 5, 18, 12),
  item(8, INV.root, "Welcome notecard", 7, 7),
  item(9, INV.root, "Hello script", 10, 10),
  item(10, INV.root, "Wood texture", 0, 0),
];
const NOTECARD_TEXT = "Welcome to the mock grid!\nThis notecard came through the asset transfer protocol.";
const SCRIPT_TEXT = 'default\n{\n    touch_start(integer n)\n    {\n        llSay(0, "Hello!");\n    }\n}\n';
const notecardAsset = (text) => `Linden text version 2\n{\nLLEmbeddedItems version 1\n{\ncount 0\n}\nText length ${Buffer.byteLength(text)}\n${text}}\n`;
let savedNotecard = null;
const profileNotes = new Map(); // avatar id -> your notes about them
const cofItems = [];
let cofVersion = 1;

let pendingEvents = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const body = raw.toString();
  if (req.url.startsWith("/seed")) {
    seen.push("seed");
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    const base = `http://127.0.0.1:${HTTP_PORT}`;
    return res.end(toXML({ EventQueueGet: `${base}/eq`, ViewerAsset: `${base}/asset`, FetchInventoryDescendents2: `${base}/fetchinv`, FetchInventory2: `${base}/fetchitems`, UpdateAvatarAppearance: `${base}/appearance`, AgentPreferences: `${base}/prefs`, UpdateNotecardAgentInventory: `${base}/notecard`, UpdateScriptAgent: `${base}/script`, NewFileAgentInventory: `${base}/newfile` }));
  }
  // texture uploads (the MCP interface's upload_begin / upload_inline): the body must be a J2K codestream
  if (req.url === "/newfile") {
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ state: "upload", uploader: `http://127.0.0.1:${HTTP_PORT}/newfile-upload` }));
  }
  if (req.url === "/newfile-upload") {
    const j2c = raw[0] === 0xff && raw[1] === 0x4f && raw[2] === 0xff && raw[3] === 0x51;
    log("texture uploaded:", raw.length, "bytes", j2c ? "(J2K codestream)" : "(NOT a J2K codestream)");
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    if (!j2c) return res.end(toXML({ state: "error", message: "not a JPEG 2000 codestream" }));
    return res.end(toXML({ state: "complete", new_asset: "d0000000-0000-4000-8000-0000000000bb", new_inventory_item: "d0000000-0000-4000-8000-0000000000bc" }));
  }
  if (req.url === "/notecard" || req.url === "/script") {
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ state: "upload", uploader: `http://127.0.0.1:${HTTP_PORT}${req.url}-upload` }));
  }
  if (req.url === "/notecard-upload") {
    savedNotecard = body;
    log("notecard saved", JSON.stringify(body.slice(0, 160)));
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ state: "complete", new_asset: "d0000000-0000-4000-8000-0000000000aa" }));
  }
  if (req.url === "/script-upload") {
    const ok = body.includes("default");
    log("script saved, compiles:", ok);
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ state: "complete", compiled: ok, errors: ok ? [] : ["(0, 0) : ERROR : Syntax error"] }));
  }
  if (req.url.startsWith("/fetchinv")) {
    seen.push("fetchinv");
    const ids = [...body.matchAll(/<key>folder_id<\/key><(?:uuid|string)>([^<]+)<\/(?:uuid|string)>/g)].map((m) => m[1]);
    const folders = ids.map((id) => ({
      folder_id: id, owner_id: AGENT, agent_id: AGENT, version: id === INV.cof ? cofVersion : 1, descendents: 0,
      categories: INV_FOLDERS.filter((f) => f.parent === id).map((f) => ({ category_id: f.id, name: f.name, parent_id: f.parent, type_default: f.type })),
      items: id === INV.cof ? cofItems : INV_ITEMS.filter((i) => i.parent_id === id),
    }));
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ folders }));
  }
  if (req.url.startsWith("/fetchitems")) {
    const ids = [...body.matchAll(/<key>item_id<\/key><(?:uuid|string)>([^<]+)<\/(?:uuid|string)>/g)].map((m) => m[1]);
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ agent_id: AGENT, items: INV_ITEMS.filter((i) => ids.includes(i.item_id)) }));
  }
  if (req.url.startsWith("/prefs")) {
    log("hover height", body.match(/<real>([^<]+)/)?.[1]);
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ success: true }));
  }
  if (req.url.startsWith("/appearance")) {
    seen.push("appearance");
    log("appearance update", body.match(/<integer>(\d+)/)?.[1]);
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ success: true }));
  }
  if (req.url === "/music.wav") {
    // 30 s of a quiet 440 Hz tone (8 kHz mono 8-bit), as a parcel music stream
    const rate = 8000, n = rate * 30;
    const wav = Buffer.alloc(44 + n);
    wav.write("RIFF", 0); wav.writeUInt32LE(36 + n, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write("data", 36); wav.writeUInt32LE(n, 40);
    for (let i = 0; i < n; i++) wav[44 + i] = 128 + Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / rate));
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Access-Control-Allow-Origin": "*" });
    return res.end(wav);
  }
  if (req.url.startsWith("/eq")) {
    seen.push("eq");
    const deadline = Date.now() + 1500;
    while (!pendingEvents.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (!pendingEvents.length) {
      res.writeHead(502);
      return res.end();
    }
    const events = pendingEvents.splice(0);
    res.writeHead(200, { "Content-Type": "application/llsd+xml" });
    return res.end(toXML({ id: Date.now() % 100000, events }));
  }
  if (req.url.startsWith("/asset") && req.url.includes("animatn_id")) {
    const id = new URL(req.url, "http://x").searchParams.get("animatn_id");
    seen.push("anim");
    if (ANIMS[id]) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(Buffer.from(ANIMS[id]));
    }
    res.writeHead(404);
    return res.end();
  }
  if (req.url.startsWith("/asset") && req.url.includes("mesh_id")) {
    seen.push("mesh");
    const meshId = new URL(req.url, "http://x").searchParams.get("mesh_id");
    let body = meshId === SOFA_MESH_ID ? sofaMesh() : plateMesh();
    // honour byte ranges like the real asset servers
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
    if (m) {
      log("mesh range", meshId.slice(-2), m[0]);
      const a = Number(m[1]), b = Math.min(body.length - 1, Number(m[2]));
      res.writeHead(206, { "Content-Type": "application/vnd.ll.mesh", "Content-Range": `bytes ${a}-${b}/${body.length}`, "Content-Length": b - a + 1 });
      return res.end(body.subarray(a, b + 1));
    }
    res.writeHead(200, { "Content-Type": "application/vnd.ll.mesh" });
    return res.end(body);
  }
  if (req.url.startsWith("/asset")) {
    // Serve MOCK_TEXTURE (a .j2c file) for every texture request, if given
    if (process.env.MOCK_TEXTURE && req.url.includes("texture_id")) {
      seen.push("texture");
      res.writeHead(200, { "Content-Type": "image/x-j2c" });
      return res.end(fs.readFileSync(process.env.MOCK_TEXTURE));
    }
    res.writeHead(404);
    return res.end();
  }
  // login
  seen.push("login");
  log("login request", body.includes("login_to_simulator") ? "ok" : "??");
  res.writeHead(200, { "Content-Type": "text/xml" });
  res.end(loginXml());
});

// ---------------- UDP simulator ----------------
const udp = dgram.createSocket("udp4");
let seq = 1;
// "!silence <seconds>" in chat: the simulator stops answering (and listening), as a dead network looks
let silentUntil = 0;
function send(rinfo, name, blocks, reliable = false) {
  if (Date.now() < silentUntil) return;
  const pkt = codec.buildPacket(name, blocks, seq++, { reliable });
  udp.send(pkt, rinfo.port, rinfo.address);
}

function motion(pos, rotZ = 0) {
  const b = new Uint8Array(60);
  const dv = new DataView(b.buffer);
  dv.setFloat32(0, pos[0], true);
  dv.setFloat32(4, pos[1], true);
  dv.setFloat32(8, pos[2], true);
  dv.setFloat32(44, rotZ, true);
  return b;
}

function te0(color, tex) {
  return te(color, tex);
}

function te(color, tex = "5748decc-f629-461c-9a36-a35a221fe21f") {
  const blank = tex.replace(/-/g, "");
  const out = [];
  for (let i = 0; i < 16; i++) out.push(parseInt(blank.substr(i * 2, 2), 16));
  out.push(0, 255 - color[0], 255 - color[1], 255 - color[2], 0, 0);
  return Uint8Array.from(out);
}

function meshParams(id) {
  // one extra param: type 0x60 (PARAMS_MESH, as Second Life sends it), 17 bytes: asset uuid + type 5 (mesh)
  const out = [1, 0x60, 0, 17, 0, 0, 0];
  const h = id.replace(/-/g, "");
  for (let i = 0; i < 16; i++) out.push(parseInt(h.substr(i * 2, 2), 16));
  out.push(5);
  return Uint8Array.from(out);
}

const OWNED = (1 << 2) | (1 << 3) | (1 << 5) | (1 << 8) | (1 << 17); // modify, copy, you-owner, move, transfer
const liveObjects = new Map(); // localId -> props (for echoing edits)
let nextLocal = 100;

function objectBlock(id, props) {
  liveObjects.set(id, props);
  return {
    ID: id,
    State: props.state || 0,
    FullID: props.fullId || `dddddddd-0000-4000-8000-${String(id).padStart(12, "0")}`,
    CRC: 1,
    PCode: props.pcode ?? 9,
    Material: 3,
    ClickAction: 0,
    Scale: props.scale || [1, 1, 1],
    ObjectData: motion(props.pos),
    ParentID: props.parent || 0,
    UpdateFlags: props.flags ?? 0,
    PathCurve: props.pathCurve ?? 0x10,
    ProfileCurve: props.profileCurve ?? 1,
    PathBegin: 0,
    PathEnd: 0,
    PathScaleX: 100,
    PathScaleY: props.pathScaleY ?? 100,
    PathRevolutions: 0,
    TextureEntry: te(props.color || [200, 200, 200], props.texture),
    NameValue: props.nv ? stringToBytes(props.nv) : new Uint8Array(0),
    Text: props.text ? stringToBytes(props.text) : new Uint8Array(0),
    TextColor: Uint8Array.from([255, 255, 255, 0]),
    ExtraParams: props.mesh ? meshParams(props.mesh) : Uint8Array.from([0]),
  };
}

function welcome(rinfo) {
  send(rinfo, "RegionHandshake", {
    RegionInfo: { RegionFlags: 0, SimAccess: 13, SimName: stringToBytes("Mock Region"), WaterHeight: 20, TerrainStartHeight00: 10, TerrainStartHeight01: 10, TerrainStartHeight10: 10, TerrainStartHeight11: 10, TerrainHeightRange00: 40, TerrainHeightRange01: 40, TerrainHeightRange10: 40, TerrainHeightRange11: 40 },
    RegionInfo2: { RegionID: "eeeeeeee-0000-4000-8000-000000000005" },
    RegionInfo3: {},
    RegionInfo4: [],
  }, true);
  send(rinfo, "AgentMovementComplete", { AgentData: { AgentID: AGENT, SessionID: SESSION }, Data: { Position: [128, 120, 23], LookAt: [0, 1, 0], RegionHandle: HANDLE, Timestamp: 0 }, SimData: { ChannelVersion: stringToBytes("Mock 1.0") } }, true);
  send(rinfo, "SimulatorViewerTimeMessage", { TimeInfo: { SunDirection: [0.3, 0.2, 0.9], SecPerDay: 14400, SecPerYear: 1000 } });
  // terrain: a few flat patches at different heights
  for (let py = 0; py < 16; py++) send(rinfo, "LayerData", { LayerID: { Type: 0x4c }, LayerData: { Data: flatPatches(py) } });
  const objs = [
    objectBlock(10, { pos: [128, 130, 22.5], scale: [10, 10, 0.5], color: [180, 170, 150] }),
    objectBlock(11, { pos: [126, 128, 24], color: [255, 255, 255], text: "Mock box", texture: "f0f0f0f0-0000-4000-8000-00000000000a", flags: OWNED }),
    objectBlock(12, { pos: [130, 128, 24], profileCurve: 0, color: [80, 150, 230] }),
    objectBlock(13, { pos: [128, 126, 24.5], pathCurve: 0x20, profileCurve: 5, color: [240, 200, 80] }),
    objectBlock(20, { pcode: 47, fullId: AGENT, pos: [128, 120, 23.4], scale: [0.45, 0.6, 1.9], nv: "FirstName STRING RW SV Test\nLastName STRING RW SV Resident\nTitle STRING RW SV " }),
    objectBlock(22, { pos: [0, 0, 0], parent: 21, state: 0x10, mesh: MESH_ID, texture: BOM_UPPER, color: [255, 255, 255] }),
    objectBlock(23, { pos: [0, 0, 0], scale: [0.15, 0.15, 0.1], parent: 21, state: 0x72, name: "OpenCollar 8.3" }),
    objectBlock(24, { pos: [0, 0, 0], scale: [0.15, 0.15, 0.1], parent: 21, state: 0xc1, name: "Mama Allpa tummy", text: "Week 12" }),
    objectBlock(21, { pcode: 47, fullId: "cccccccc-0000-4000-8000-000000000003", pos: [131, 125, 23.4], scale: [0.45, 0.6, 1.8], nv: "FirstName STRING RW SV Ada\nLastName STRING RW SV Example\nTitle STRING RW SV Mock friend" }),
  ];
  send(rinfo, "ObjectUpdate", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: objs.slice(0, 3) }, true);
  send(rinfo, "ObjectUpdate", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: objs.slice(3) }, true);
  // Objects the way Second Life usually sends them: ObjectUpdateCompressed.
  // The sofa's own prim shape is a hollow cylinder; drawn right it is the mesh.
  send(rinfo, "ObjectUpdateCompressed", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: [
    { UpdateFlags: 0, Data: compressedObject(30, { fullId: "dddddddd-0000-4000-8000-000000000030", pos: [133, 121, 23.4], scale: [2.2, 0.9, 0.9], mesh: SOFA_MESH_ID, volume: { pathCurve: 0x10, profileCurve: 0x00, hollow: 30000 }, color: [200, 40, 40], text: "" }) },
  ] }, true);
  send(rinfo, "CoarseLocationUpdate", { Location: [{ X: 131, Y: 125, Z: 6 }, { X: 128, Y: 120, Z: 6 }], Index: { You: 1, Prey: -1 }, AgentData: [{ AgentID: "cccccccc-0000-4000-8000-000000000003" }, { AgentID: AGENT }] });
  send(rinfo, "OnlineNotification", { AgentBlock: [{ AgentID: "cccccccc-0000-4000-8000-000000000003" }] }, true);
  send(rinfo, "AvatarAnimation", { Sender: { ID: AGENT }, AnimationList: [{ AnimID: ANIM_IDLE, AnimSequenceID: 1 }], AnimationSourceList: [], PhysicalAvatarEventList: [] }, true);
  send(rinfo, "AvatarAnimation", { Sender: { ID: "cccccccc-0000-4000-8000-000000000003" }, AnimationList: [{ AnimID: ANIM_IDLE, AnimSequenceID: 1 }, { AnimID: ANIM_WAVE, AnimSequenceID: 2 }], AnimationSourceList: [], PhysicalAvatarEventList: [] }, true);
  if (process.env.MOCK_TEXTURE) {
    // legacy (version 0) appearance: bakes fetched as ordinary textures
    const tex = Uint8Array.from([...Array(16)].map(() => 0xbb));
    const teBytes = [...tex, 0x81, 0x00 | 0x07, 0x00]; // placeholder rewritten below
    void teBytes;
    send(rinfo, "AvatarAppearance", { Sender: { ID: "cccccccc-0000-4000-8000-000000000003", IsTrial: false }, ObjectData: { TextureEntry: bakeTE("b0000000-0000-4000-8000-0000000000b9") }, VisualParam: shapeBytes({ 80: 1, 33: 0.9, 105: 0.8 }).map((ParamValue) => ({ ParamValue })), AppearanceData: [{ AppearanceVersion: 0, CofVersion: 1, Flags: 0 }], AppearanceHover: [], AttachmentBlock: [] }, true);
  }
  send(rinfo, "ChatFromSimulator", { ChatData: { FromName: stringToBytes("Ada Example"), SourceID: "cccccccc-0000-4000-8000-000000000003", OwnerID: "cccccccc-0000-4000-8000-000000000003", SourceType: 1, ChatType: 1, Audible: 1, Position: [131, 125, 23], Message: stringToBytes("Hi there, welcome to the mock region!") } }, true);
}

// Appearance bytes for the transmitted visual params: defaults, with some
// params overridden by a 0..1 fraction of their range (80 = male, 33 = height).
function shapeBytes(overrides = {}) {
  let params = [];
  try {
    params = JSON.parse(fs.readFileSync(new URL("../server/data/character/visual_params.json", import.meta.url), "utf8"));
  } catch {
    return [];
  }
  const first = new Map();
  for (const p of params) if (!first.has(p.id)) first.set(p.id, p);
  const ids = [...first.values()].filter((p) => p.group === 0 || p.group === 3).map((p) => p.id).sort((a, b) => a - b);
  return ids.map((id) => {
    const p = first.get(id);
    const f = id in overrides ? overrides[id] : (p.def - p.min) / (p.max - p.min);
    return Math.max(0, Math.min(255, Math.round(f * 255)));
  });
}

// Texture entry whose upper-body bake (slot 9) is `id`; everything else default.
function bakeTE(id) {
  const out = [];
  const uuid = (u) => { const h = u.replace(/-/g, ""); for (let i = 0; i < 16; i++) out.push(parseInt(h.substr(i * 2, 2), 16)); };
  uuid("c228d1cf-4b5d-4ba8-84f4-899a0796aa97");
  // face bitfield for face 9 = 1<<9 = 0b1000000000 -> 7-bit groups [0b100, 0b0000000] -> [0x84, 0x00]
  out.push(0x84, 0x00);
  uuid(id);
  out.push(0); // end of texture exceptions
  out.push(0, 0, 0, 0, 0); // colour white
  out.push(...new Uint8Array(new Float32Array([1]).buffer), 0, ...new Uint8Array(new Float32Array([1]).buffer), 0);
  out.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  return Uint8Array.from(out);
}

// bit writer for terrain patches (same packing as the simulator)
function flatPatches(py) {
  const bytes = [];
  let cur = 0, n = 0;
  const bit = (b) => { cur = (cur << 1) | (b & 1); if (++n === 8) { bytes.push(cur); cur = 0; n = 0; } };
  const bits = (v, cnt) => { let shift = 0; while (cnt > 0) { const c = Math.min(8, cnt); const byte = Math.floor(v / 2 ** shift) & ((1 << c) - 1); for (let k = c - 1; k >= 0; k--) bit((byte >> k) & 1); cnt -= c; shift += 8; } };
  bits(264, 16); bits(16, 8); bits(0x4c, 8);
  for (let px = 0; px < 16; px++) {
    const d = Math.hypot(px - 7.5, py - 7.5);
    const h = 14 + Math.max(0, 8 - d) * 1.2;
    const f = new DataView(new ArrayBuffer(4));
    f.setFloat32(0, h, true);
    bits(0, 8); bits(f.getUint32(0, true), 32); bits(0, 16); bits((px << 5) | py, 10);
    bit(1); bit(0);
  }
  bits(97, 8);
  if (n) bytes.push(cur << (8 - n));
  return Uint8Array.from(bytes);
}

udp.on("message", (raw, rinfo) => {
  let p;
  try {
    p = codec.decodePacket(new Uint8Array(raw));
  } catch (e) {
    log("bad packet", e.message);
    return;
  }
  if (Date.now() < silentUntil) return;
  if (p.reliable) send(rinfo, "PacketAck", { Packets: [{ ID: p.seq }] });
  if (p.name !== "AgentUpdate" && p.name !== "PacketAck" && p.name !== "StartPingCheck") {
    seen.push(p.name);
    log("<-", p.name);
  }
  switch (p.name) {
    case "StartPingCheck":
      send(rinfo, "CompletePingCheck", { PingID: { PingID: p.blocks.PingID[0].PingID } });
      break;
    case "CompleteAgentMovement":
      welcome(rinfo);
      break;
    case "ParcelPropertiesRequest":
      // the parcel's music: a short tone served below, so a viewer can stream it
      pendingEvents.push({ message: "ParcelProperties", body: { ParcelData: [{ SequenceID: 0, LocalID: 1, Name: "Mock parcel", MusicURL: `http://127.0.0.1:${HTTP_PORT}/music.wav`, MediaURL: "", MediaID: "00000000-0000-0000-0000-000000000000" }], MediaData: [{ MediaType: "", MediaDesc: "" }] } });
      break;
    case "ChatFromViewer": {
      const text = new TextDecoder().decode(p.blocks.ChatData[0].Message).replace(/\0$/, "");
      // "!im <text>": Ada Example sends <text> as an IM (to test the AI answering IMs)
      const imText = text.match(/^!im (.+)$/s);
      if (imText) {
        send(rinfo, "ImprovedInstantMessage", { AgentData: { AgentID: "cccccccc-0000-4000-8000-000000000003", SessionID: SESSION }, MessageBlock: { ToAgentID: AGENT, Dialog: 0, ID: SESSION, FromAgentName: stringToBytes("Ada Example"), Message: stringToBytes(imText[1]), BinaryBucket: new Uint8Array(1) }, EstateBlock: {} }, true);
        break;
      }
      const quiet = text.match(/^!silence (\d+)$/);
      if (quiet) {
        silentUntil = Date.now() + Number(quiet[1]) * 1000;
        log("silent for", quiet[1], "s");
        break;
      }
      send(rinfo, "ChatFromSimulator", { ChatData: { FromName: stringToBytes("Test"), SourceID: AGENT, OwnerID: AGENT, SourceType: 1, ChatType: 1, Audible: 1, Position: [128, 120, 23], Message: stringToBytes(text) } }, true);
      // "!ada <text>": Ada Example says <text> nearby (to test the AI chat)
      const as = text.match(/^!ada (.+)$/s);
      if (as) send(rinfo, "ChatFromSimulator", { ChatData: { FromName: stringToBytes("Ada Example"), SourceID: "cccccccc-0000-4000-8000-000000000003", OwnerID: "cccccccc-0000-4000-8000-000000000003", SourceType: 1, ChatType: 1, Audible: 1, Position: [131, 125, 23], Message: stringToBytes(as[1]) } }, true);
      break;
    }
    case "ImprovedInstantMessage": {
      const m = p.blocks.MessageBlock[0];
      if (m.Dialog === 0) {
        send(rinfo, "ImprovedInstantMessage", { AgentData: { AgentID: m.ToAgentID, SessionID: SESSION }, MessageBlock: { ToAgentID: AGENT, Dialog: 0, ID: m.ID, FromAgentName: stringToBytes("Ada Example"), Message: stringToBytes("Got your IM: " + new TextDecoder().decode(m.Message).replace(/\0$/, "")), BinaryBucket: new Uint8Array(1) }, EstateBlock: {} }, true);
      }
      break;
    }
    case "LinkInventoryItem": {
      const b = p.blocks.InventoryBlock[0];
      const target = INV_ITEMS.find((i) => i.item_id === b.OldItemID);
      if (target) {
        cofItems.push({ ...target, item_id: `c0000000-0000-4000-8000-${String(cofItems.length + 1).padStart(12, "0")}`, parent_id: INV.cof, type: 24, asset_id: target.item_id });
        cofVersion++;
        log("linked", target.name);
      }
      break;
    }
    case "RemoveInventoryItem":
      for (const d of p.blocks.InventoryData) {
        const i = cofItems.findIndex((x) => x.item_id === d.ItemID);
        if (i >= 0) {
          log("unlinked", cofItems[i].name);
          cofItems.splice(i, 1);
          cofVersion++;
        }
      }
      break;
    case "RezSingleAttachmentFromInv":
      log("attach", new TextDecoder().decode(p.blocks.ObjectData[0].Name).replace(/\0$/, ""), p.blocks.ObjectData[0].AttachmentPt);
      break;
    case "TeleportLandmarkRequest":
      log("landmark teleport", p.blocks.Info[0].LandmarkID);
      send(rinfo, "TeleportLocal", { Info: { AgentID: AGENT, LocationID: 0, Position: [100, 100, 25], LookAt: [1, 0, 0], TeleportFlags: 0 } }, true);
      break;
    case "DirFindQuery": {
      const q = p.blocks.QueryData[0];
      const text = new TextDecoder().decode(q.QueryText).replace(/\0$/, "");
      if (q.QueryFlags & 1) {
        send(rinfo, "DirPeopleReply", { AgentData: { AgentID: AGENT }, QueryData: { QueryID: q.QueryID }, QueryReplies: [
          { AgentID: "cccccccc-0000-4000-8000-000000000003", FirstName: stringToBytes("Ada"), LastName: stringToBytes("Example"), Group: stringToBytes(""), Online: true, Reputation: 0 },
          { AgentID: "cccccccc-0000-4000-8000-000000000009", FirstName: stringToBytes(`${text}fan`), LastName: stringToBytes("Resident"), Group: stringToBytes(""), Online: false, Reputation: 0 },
        ] }, true);
      }
      break;
    }
    case "DirPlacesQuery": {
      const q = p.blocks.QueryData[0];
      send(rinfo, "DirPlacesReply", { AgentData: { AgentID: AGENT }, QueryData: [{ QueryID: q.QueryID }], QueryReplies: [
        { ParcelID: "a1000000-0000-4000-8000-000000000001", Name: stringToBytes("Mock Plaza"), ForSale: false, Auction: false, Dwell: 1234 },
        { ParcelID: "a1000000-0000-4000-8000-000000000002", Name: stringToBytes("Sunset Beach"), ForSale: false, Auction: false, Dwell: 456 },
      ], StatusData: [] }, true);
      break;
    }
    case "ParcelInfoRequest": {
      const id = p.blocks.Data[0].ParcelID;
      send(rinfo, "ParcelInfoReply", { AgentData: { AgentID: AGENT }, Data: { ParcelID: id, OwnerID: AGENT, Name: stringToBytes(id.endsWith("1") ? "Mock Plaza" : "Sunset Beach"), Desc: stringToBytes("A place for testing the search window."), ActualArea: 4096, BillableArea: 4096, Flags: 0, GlobalX: REGION_X + 140, GlobalY: REGION_Y + 130, GlobalZ: 25, SimName: stringToBytes("Mock Region"), SnapshotID: "00000000-0000-0000-0000-000000000000", Dwell: 1234, SalePrice: 0, AuctionID: 0 } }, true);
      break;
    }
    case "AvatarPropertiesRequest": {
      const id = p.blocks.AgentData[0].AvatarID;
      send(rinfo, "AvatarPropertiesReply", { AgentData: { AgentID: AGENT, AvatarID: id }, PropertiesData: { PartnerID: "cccccccc-0000-4000-8000-000000000009", AboutText: stringToBytes("Hello! I live on the mock grid."), FLAboutText: stringToBytes("In real life I test viewers."), BornOn: stringToBytes("1/2/2007"), ProfileURL: stringToBytes("https://example.com/"), CharterMember: new Uint8Array(0), Flags: 16 | 4 } }, true);
      // the simulator answers the same request with interests and groups too
      send(rinfo, "AvatarInterestsReply", { AgentData: { AgentID: AGENT, AvatarID: id }, PropertiesData: { WantToMask: 0b101, WantToText: stringToBytes("make friends"), SkillsMask: 0b10000, SkillsText: new Uint8Array(0), LanguagesText: stringToBytes("English, Norsk") } }, true);
      send(rinfo, "AvatarGroupsReply", { AgentData: { AgentID: AGENT, AvatarID: id }, GroupData: [
        { GroupPowers: 0n, AcceptNotices: true, GroupTitle: stringToBytes("Member"), GroupID: "b1000000-0000-4000-8000-000000000001", GroupName: stringToBytes("Mock Builders"), GroupInsigniaID: "00000000-0000-0000-0000-000000000000" },
      ], NewGroupData: { ListInProfile: true } }, true);
      break;
    }
    case "GenericMessage": {
      const method = bytesToString(p.blocks.MethodData[0].Method);
      const params = p.blocks.ParamList.map((x) => bytesToString(x.Parameter));
      const target = params[0];
      if (method === "avatarpicksrequest") {
        send(rinfo, "AvatarPicksReply", { AgentData: { AgentID: AGENT, TargetID: target }, Data: [{ PickID: "e1000000-0000-4000-8000-000000000001", PickName: stringToBytes("Mock Plaza") }] }, true);
      } else if (method === "avatarclassifiedsrequest") {
        send(rinfo, "AvatarClassifiedReply", { AgentData: { AgentID: AGENT, TargetID: target }, Data: [] }, true);
      } else if (method === "avatarnotesrequest") {
        send(rinfo, "AvatarNotesReply", { AgentData: { AgentID: AGENT }, Data: { TargetID: target, Notes: stringToBytes(profileNotes.get(target) || "") } }, true);
      } else if (method === "pickinforequest") {
        send(rinfo, "PickInfoReply", { AgentData: { AgentID: AGENT }, Data: { PickID: params[1], CreatorID: target, TopPick: false, ParcelID: "a1000000-0000-4000-8000-000000000001", Name: stringToBytes("Mock Plaza"), Desc: stringToBytes("My favourite place on the mock grid. The fountain: http://maps.secondlife.com/secondlife/Mock%20Region/60/70/24"), SnapshotID: "00000000-0000-0000-0000-000000000000", User: stringToBytes("Mock Plaza"), OriginalName: stringToBytes("Mock Plaza"), SimName: stringToBytes("Mock Region"), PosGlobal: [REGION_X + 140, REGION_Y + 130, 25], SortOrder: 0, Enabled: true } }, true);
      } else log("generic message", method, params);
      break;
    }
    case "TeleportLocationRequest": {
      const i = p.blocks.Info[0];
      log("teleport to", String(i.RegionHandle), JSON.stringify(i.Position.map((v) => Math.round(v))));
      break;
    }
    case "SetStartLocationRequest": {
      const d = p.blocks.StartLocationData[0];
      log("home set to", bytesToString(d.SimName), JSON.stringify(d.LocationPos.map((v) => Math.round(v))));
      send(rinfo, "AlertMessage", { AlertData: { Message: stringToBytes("Home position set.") }, AlertInfo: [], AgentInfo: [] }, true);
      break;
    }
    case "AvatarNotesUpdate": {
      const d = p.blocks.Data[0];
      profileNotes.set(d.TargetID, bytesToString(d.Notes));
      log("notes saved for", d.TargetID);
      break;
    }
    case "TransferRequest": {
      const t = p.blocks.TransferInfo[0];
      const prm = t.Params;
      const itemId = [...prm.subarray(64, 80)].map((b, i) => (i === 4 || i === 6 || i === 8 || i === 10 ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
      const it = INV_ITEMS.find((x) => x.item_id === itemId);
      log("transfer request for", it?.name);
      if (!it) {
        send(rinfo, "TransferInfo", { TransferInfo: { TransferID: t.TransferID, ChannelType: 2, TargetType: 0, Status: -2, Size: 0, Params: prm } }, true);
        break;
      }
      const data = Buffer.from(it.type === 7 ? (savedNotecard || notecardAsset(NOTECARD_TEXT)) : SCRIPT_TEXT);
      send(rinfo, "TransferInfo", { TransferInfo: { TransferID: t.TransferID, ChannelType: 2, TargetType: 0, Status: 0, Size: data.length, Params: prm } }, true);
      // two packets to exercise reassembly
      const half = Math.ceil(data.length / 2);
      send(rinfo, "TransferPacket", { TransferData: { TransferID: t.TransferID, ChannelType: 2, Packet: 1, Status: 1, Data: data.subarray(half) } }, true);
      send(rinfo, "TransferPacket", { TransferData: { TransferID: t.TransferID, ChannelType: 2, Packet: 0, Status: 0, Data: data.subarray(0, half) } }, true);
      break;
    }
    case "RequestObjectPropertiesFamily": {
      // what Nearby objects in the search window asks of every object
      const d = p.blocks.ObjectData[0];
      for (const [localId, o] of liveObjects) {
        const fullId = o.fullId || `dddddddd-0000-4000-8000-${String(localId).padStart(12, "0")}`;
        if (fullId !== d.ObjectID) continue;
        send(rinfo, "ObjectPropertiesFamily", { ObjectData: { RequestFlags: d.RequestFlags, ObjectID: fullId, OwnerID: AGENT, GroupID: "00000000-0000-0000-0000-000000000000", BaseMask: 0x7fffffff, OwnerMask: 0x7fffffff, GroupMask: 0, EveryoneMask: 0, NextOwnerMask: 0x82000, OwnershipCost: 0, SaleType: 0, SalePrice: 0, Category: 0, LastOwnerID: AGENT, Name: stringToBytes(o.name || "Object"), Description: stringToBytes(`A ${o.name || "thing"} that stands in the mock region for testing the area search.`) } }, true);
      }
      break;
    }
    case "ObjectSelect":
      for (const d of p.blocks.ObjectData) {
        const o = liveObjects.get(d.ObjectLocalID);
        if (!o) continue;
        send(rinfo, "ObjectProperties", { ObjectData: [{ ObjectID: o.fullId || `dddddddd-0000-4000-8000-${String(d.ObjectLocalID).padStart(12, "0")}`, CreatorID: AGENT, OwnerID: AGENT, GroupID: "00000000-0000-0000-0000-000000000000", CreationDate: 0n, BaseMask: 0x7fffffff, OwnerMask: 0x7fffffff, GroupMask: 0, EveryoneMask: 0, NextOwnerMask: 0x82000, OwnershipCost: 0, SaleType: 0, SalePrice: 10, AggregatePerms: 0, AggregatePermTextures: 0, AggregatePermTexturesOwner: 0, Category: 0, InventorySerial: 0, ItemID: "00000000-0000-0000-0000-000000000000", FolderID: "00000000-0000-0000-0000-000000000000", FromTaskID: "00000000-0000-0000-0000-000000000000", LastOwnerID: AGENT, Name: stringToBytes(o.name || "Object"), Description: stringToBytes("(no description)"), TouchName: new Uint8Array(0), SitName: new Uint8Array(0), TextureID: new Uint8Array(0) }] }, true);
      }
      break;
    case "MultipleObjectUpdate":
      for (const d of p.blocks.ObjectData) {
        const o = liveObjects.get(d.ObjectLocalID);
        if (!o) continue;
        const dv = new DataView(d.Data.buffer, d.Data.byteOffset, d.Data.byteLength);
        let off = 0;
        if (d.Type & 1) { o.pos = [dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true)]; off = 12; }
        if (d.Type & 2) off += 12;
        if (d.Type & 4) o.scale = [dv.getFloat32(off, true), dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true)];
        log("moved", d.ObjectLocalID, "type", d.Type, JSON.stringify(o.pos.map((v) => +v.toFixed(2))));
        send(rinfo, "ObjectUpdate", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: [objectBlock(d.ObjectLocalID, o)] }, true);
      }
      break;
    case "ObjectImage":
      for (const d of p.blocks.ObjectData) {
        const o = liveObjects.get(d.ObjectLocalID);
        log("retextured", d.ObjectLocalID, d.TextureEntry.length, "bytes");
        if (!o) continue;
        const b = objectBlock(d.ObjectLocalID, o);
        b.TextureEntry = d.TextureEntry;
        send(rinfo, "ObjectUpdate", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: [b] }, true);
      }
      break;
    case "ObjectAdd": {
      const d = p.blocks.ObjectData[0];
      const id = nextLocal++;
      log("created prim", id, "profile", d.ProfileCurve, "path", d.PathCurve, "at", JSON.stringify(d.RayEnd.map((v) => +v.toFixed(1))));
      const props = { pos: d.RayEnd, scale: d.Scale, profileCurve: d.ProfileCurve, pathCurve: d.PathCurve, flags: OWNED | 0x2, color: [220, 220, 220] };
      send(rinfo, "ObjectUpdate", { RegionData: { RegionHandle: HANDLE, TimeDilation: 65535 }, ObjectData: [objectBlock(id, props)] }, true);
      break;
    }
    case "DeRezObject":
      log("derez", p.blocks.AgentBlock[0].Destination, p.blocks.ObjectData.map((d) => d.ObjectLocalID).join(","));
      send(rinfo, "KillObject", { ObjectData: p.blocks.ObjectData.map((d) => ({ ID: d.ObjectLocalID })) }, true);
      break;
    case "ObjectName":
      for (const d of p.blocks.ObjectData) {
        const o = liveObjects.get(d.LocalID);
        if (o) o.name = new TextDecoder().decode(d.Name).replace(/\0$/, "");
        log("renamed object", d.LocalID, o?.name);
      }
      break;
    case "LogoutRequest":
      send(rinfo, "LogoutReply", { AgentData: { AgentID: AGENT, SessionID: SESSION }, InventoryData: [] }, true);
      break;
    default:
      break;
  }
});

export function start() {
  return new Promise((resolve) => {
    udp.bind(UDP_PORT, "127.0.0.1", () => server.listen(HTTP_PORT, "127.0.0.1", () => {
      log(`login http://127.0.0.1:${HTTP_PORT}/ · sim udp 127.0.0.1:${UDP_PORT}`);
      resolve();
    }));
  });
}
export function stop() {
  udp.close();
  server.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
