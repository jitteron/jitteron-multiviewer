import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMethodResponse, buildMethodCall } from "../server/login.js";
import { toXML, fromXML, fromBinary, LLSD } from "../client/src/net/llsd.js";
import { decodeLayer } from "../client/src/world/terrain.js";
import { parseTextureEntry, parseCompressedObject, parseTerseUpdate, parseExtraParams, SCULPT_MESH } from "../client/src/world/objects.js";

test("xml-rpc login response", () => {
  const xml = `<?xml version="1.0"?><methodResponse><params><param><value><struct>
    <member><name>login</name><value><string>true</string></value></member>
    <member><name>circuit_code</name><value><i4>123456</i4></value></member>
    <member><name>first_name</name><value>"Ada"</value></member>
    <member><name>sim_port</name><value><int>13005</int></value></member>
    <member><name>buddy-list</name><value><array><data><value><struct><member><name>buddy_id</name><value><string>abc</string></value></member></struct></value></data></array></value></member>
    <member><name>empty</name><value><array><data/></array></value></member>
    <member><name>msg</name><value><string>a &amp; b</string></value></member>
  </struct></value></param></params></methodResponse>`;
  const r = parseMethodResponse(xml);
  assert.equal(r.login, "true");
  assert.equal(r.circuit_code, 123456);
  assert.equal(r.first_name, '"Ada"');
  assert.equal(r["buddy-list"][0].buddy_id, "abc");
  assert.deepEqual(r.empty, []);
  assert.equal(r.msg, "a & b");
  const call = buildMethodCall("login_to_simulator", { first: "A<B", options: ["x"], n: 3, ok: true });
  assert.match(call, /<name>first<\/name><value><string>A&lt;B<\/string>/);
});

test("llsd xml roundtrip", () => {
  const v = { a: 1, b: 2.5, s: "x<y", arr: [true, false, null], id: LLSD.uuid("11111111-2222-3333-4444-555555555555"), bin: new Uint8Array([1, 2, 3]) };
  const back = fromXML(toXML(v));
  assert.equal(back.a, 1);
  assert.equal(back.b, 2.5);
  assert.equal(back.s, "x<y");
  assert.deepEqual(back.arr, [true, false, undefined]);
  assert.equal(back.id, "11111111-2222-3333-4444-555555555555");
  assert.deepEqual(Array.from(back.bin), [1, 2, 3]);
  assert.deepEqual(fromXML('<?xml version="1.0" ?><llsd><map><key>events</key><array /><key>id</key><integer>4</integer></map></llsd>'), { events: [], id: 4 });
});

test("llsd binary", () => {
  // {'a': 5, 'b': [ 'hi' ]}
  const parts = [0x7b, 0, 0, 0, 2, 0x6b, 0, 0, 0, 1, 0x61, 0x69, 0, 0, 0, 5, 0x6b, 0, 0, 0, 1, 0x62, 0x5b, 0, 0, 0, 1, 0x73, 0, 0, 0, 2, 0x68, 0x69, 0x5d, 0x7d, 0xff];
  const { value, end } = fromBinary(Uint8Array.from(parts));
  assert.deepEqual(value, { a: 5, b: ["hi"] });
  assert.equal(end, parts.length - 1);
});

// Minimal bit writer mirroring the simulator's packer, to round-trip a patch.
class BitWriter {
  constructor() { this.bytes = []; this.cur = 0; this.n = 0; }
  bit(b) { this.cur = (this.cur << 1) | (b & 1); if (++this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; } }
  bits(v, n) {
    // little-endian byte chunks, MSB first within each chunk
    let shift = 0;
    while (n > 0) { const c = Math.min(8, n); const byte = Math.floor(v / 2 ** shift) & ((1 << c) - 1); for (let k = c - 1; k >= 0; k--) this.bit((byte >> k) & 1); n -= c; shift += 8; }
  }
  done() { if (this.n) { this.bytes.push(this.cur << (8 - this.n)); } return Uint8Array.from(this.bytes); }
}

test("terrain patch decodes a flat patch", () => {
  const w = new BitWriter();
  w.bits(264, 16); w.bits(16, 8); w.bits(0x4c, 8); // group header
  const f = new DataView(new ArrayBuffer(4)); f.setFloat32(0, 21.5, true);
  w.bits(0x00, 8); // quant_wbits: prequant 2, wbits 2
  w.bits(f.getUint32(0, true), 32); // dc offset
  w.bits(0, 16); // range 0 -> flat
  w.bits((3 << 5) | 7, 10); // patch x=3 y=7
  w.bit(1); w.bit(0); // EOB immediately
  w.bits(97, 8); // end of patches
  const layer = decodeLayer(w.done(), 0x4c);
  assert.equal(layer.patches.length, 1);
  assert.equal(layer.patches[0].px, 3);
  assert.equal(layer.patches[0].py, 7);
  for (const h of layer.patches[0].heights) assert.ok(Math.abs(h - 21.5) < 1e-4);
});

test("terrain patch DC coefficient", () => {
  const w = new BitWriter();
  w.bits(264, 16); w.bits(16, 8); w.bits(0x4c, 8);
  const f = new DataView(new ArrayBuffer(4)); f.setFloat32(0, 10, true);
  w.bits(0x0a, 8); // prequant 2 (quantize 4), wbits 12
  w.bits(f.getUint32(0, true), 32);
  w.bits(8, 16); // range
  w.bits(0, 10);
  w.bit(1); w.bit(1); w.bit(0); w.bits(300, 12); // +300 DC
  w.bit(1); w.bit(0); // EOB
  w.bits(97, 8);
  const layer = decodeLayer(w.done(), 0x4c);
  const h = layer.patches[0].heights;
  // DC term only -> flat: 300 * (1/sqrt2)^2 * 2/16 * range/quantize + range/2 + dc
  const expect = 300 * 0.5 * (2 / 16) * (8 / 4) + 8 / 4 * 2 + 10;
  for (const v of h) assert.ok(Math.abs(v - expect) < 1e-3, `${v} vs ${expect}`);
});

test("texture entry defaults and exceptions", () => {
  const id = (b) => new Array(16).fill(b);
  const bytes = [
    ...id(0xaa), 0x82, 0x00, ...id(0xbb), 0x00, // face 7 override (bitfield 0x80 -> two bytes: 0x81 0x00 = 128)
    0, 0, 0, 0, 0x00, // color white
    ...new Uint8Array(new Float32Array([2]).buffer), 0x00,
    ...new Uint8Array(new Float32Array([3]).buffer), 0x00,
    0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x20, 0x00, 0, 0, 0, 0,
  ];
  // fix bitfield: face 8 -> 1<<8 = 256 -> 7-bit groups: 0b10, 0b0000000 -> [0x82, 0x00]
  const te = parseTextureEntry(Uint8Array.from(bytes));
  assert.equal(te.faces[0].textureId, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  assert.equal(te.faces[8].textureId, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
  assert.deepEqual(te.faces[1].color, [1, 1, 1, 1]);
  assert.equal(te.faces[2].repeatU, 2);
  assert.equal(te.faces[2].repeatV, 3);
  assert.equal(te.faces[0].fullbright, true);
});

test("terse update (avatar)", () => {
  const b = new Uint8Array(60);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 77, true);
  b[5] = 1;
  dv.setFloat32(22, 100.5, true); dv.setFloat32(26, 50.25, true); dv.setFloat32(30, 22, true);
  for (let i = 34; i < 60; i += 2) dv.setUint16(i, 32768, true);
  dv.setUint16(52, 65535, true); // rotation w = 1
  const t = parseTerseUpdate(b, null);
  assert.equal(t.localId, 77);
  assert.ok(t.isAvatar);
  assert.deepEqual(t.position, [100.5, 50.25, 22]);
  assert.ok(Math.abs(t.rotation[3]) > 0.99);
});

test("compressed object update", () => {
  const out = [];
  const u8 = (v) => out.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const u32 = (v) => { u16(v & 0xffff); u16(v >>> 16); };
  const f32 = (v) => out.push(...new Uint8Array(new Float32Array([v]).buffer));
  for (let i = 0; i < 16; i++) u8(0x11); // full id
  u32(42); u8(9); u8(0); u32(0); u8(3); u8(0);
  f32(1); f32(2); f32(3); // scale
  f32(10); f32(20); f32(30); // pos
  f32(0); f32(0); f32(0); // rot
  u32(0x20 | 0x04); // parent + text
  for (let i = 0; i < 16; i++) u8(0x22); // owner
  u32(5); // parent id
  for (const c of "hi") u8(c.charCodeAt(0)); u8(0); u8(255); u8(0); u8(0); u8(0); // text + colour
  u8(0); // no extra params
  u8(0x10); u16(0); u16(0); u8(100); u8(100); for (let i = 0; i < 9; i++) u8(0); u8(1); u16(0); u16(0); u16(0); // volume
  u32(0); // empty TE
  const o = parseCompressedObject(Uint8Array.from(out));
  assert.equal(o.localId, 42);
  assert.equal(o.parentId, 5);
  assert.deepEqual(o.scale, [1, 2, 3]);
  assert.deepEqual(o.position, [10, 20, 30]);
  assert.equal(o.text, "hi");
  assert.equal(o.volume.pathCurve, 0x10);
  assert.equal(o.volume.profileCurve, 1);
  assert.ok(Math.abs(o.volume.pathScaleX - 1) < 1e-6);
});

test("texture entry encode/decode roundtrip", async () => {
  const { encodeTextureEntry, parseTextureEntry: parse, volumeParamsToRaw, volumeParamsFromRaw } = await import("../client/src/world/objects.js");
  const te = parse(null, 8).faces;
  te[0].textureId = "11111111-2222-3333-4444-555555555555";
  te[3].textureId = "66666666-2222-3333-4444-555555555555";
  te[5].textureId = "66666666-2222-3333-4444-555555555555";
  te[2].color = [1, 0, 0, 0.5];
  te[1].repeatU = 4;
  te[7].rotation = Math.PI / 2;
  te[4].fullbright = true;
  te[6].glow = 0.2;
  const back = parse(encodeTextureEntry(te), 8).faces;
  assert.equal(back[0].textureId, te[0].textureId);
  assert.equal(back[3].textureId, te[3].textureId);
  assert.equal(back[5].textureId, te[3].textureId);
  assert.equal(back[1].textureId, "00000000-0000-0000-0000-000000000000");
  assert.ok(Math.abs(back[2].color[3] - 0.5) < 0.01 && back[2].color[1] === 0);
  assert.equal(back[1].repeatU, 4);
  assert.ok(Math.abs(back[7].rotation - Math.PI / 2) < 1e-3);
  assert.ok(back[4].fullbright && !back[0].fullbright);
  assert.ok(Math.abs(back[6].glow - 0.2) < 0.01);
  const vp = { pathCurve: 0x20, profileCurve: 0x05, pathBegin: 0.1, pathEnd: 0.9, pathScaleX: 1, pathScaleY: 0.25, pathShearX: -0.2, pathShearY: 0.1, pathTwist: 0.5, pathTwistBegin: -0.5, pathRadiusOffset: 0.1, pathTaperX: -0.3, pathTaperY: 0.4, pathRevolutions: 2, pathSkew: 0.2, profileBegin: 0.2, profileEnd: 0.8, profileHollow: 0.5 };
  const rt = volumeParamsFromRaw(volumeParamsToRaw(vp));
  for (const k of Object.keys(vp)) assert.ok(Math.abs(rt[k] - vp[k]) < 0.02, `${k}: ${rt[k]} vs ${vp[k]}`);
});

test("binary LLSD writer roundtrip (materials request body)", async () => {
  const { toBinary, fromBinary: fb, LLSD: L } = await import("../client/src/net/llsd.js");
  const v = { a: 1, b: 2.5, s: "héllo", arr: [true, false, null, new Uint8Array([1, 2, 3])], u: L.uuid("11111111-2222-3333-4444-555555555555") };
  const back = fb(toBinary(v)).value;
  assert.equal(back.a, 1);
  assert.equal(back.b, 2.5);
  assert.equal(back.s, "héllo");
  assert.deepEqual(back.arr.slice(0, 3), [true, false, undefined]);
  assert.deepEqual(Array.from(back.arr[3]), [1, 2, 3]);
  assert.equal(back.u, "11111111-2222-3333-4444-555555555555");
});

test("extra params: mesh arrives as PARAMS_MESH (0x60)", () => {
  // captured from a Second Life ObjectUpdate: one entry, type 0x60, 17 bytes (asset id + type 5)
  const hex = "0160001100000094bd5c7b1102b0247f4ab33977431e2905";
  const ex = parseExtraParams(Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))));
  assert.equal(ex.sculpt?.type, SCULPT_MESH);
  assert.equal(ex.sculpt.textureId, "94bd5c7b-1102-b024-7f4a-b33977431e29");
  assert.equal(ex._end, hex.length / 2);
  // a plain sculpt (0x30) still parses, and a mesh entry wins over it
  const sculpt = [0x30, 0, 17, 0, 0, 0, ...new Array(16).fill(0xaa), 1];
  const mesh = [0x60, 0, 17, 0, 0, 0, ...new Array(16).fill(0xbb), 5];
  assert.equal(parseExtraParams(Uint8Array.from([1, ...sculpt])).sculpt.type, 1);
  assert.equal(parseExtraParams(Uint8Array.from([2, ...mesh, ...sculpt])).sculpt.type, SCULPT_MESH);
  assert.equal(parseExtraParams(Uint8Array.from([2, ...sculpt, ...mesh])).sculpt.type, SCULPT_MESH);
});
