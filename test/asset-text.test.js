import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWearable, parseTaskInventory } from "../client/src/session/asset-text.js";
import { Transfers, assetIdFor } from "../client/src/session/transfer.js";

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const ME = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const TEX_A = "aaaaaaaa-0000-0000-0000-000000000001";
const TEX_B = "bbbbbbbb-0000-0000-0000-000000000002";

const WEARABLE = [
  "LLWearable version 22",
  "My Skin",
  "\tpermissions 0",
  "\t{",
  "\t\tbase_mask\t7fffffff",
  "\t\towner_mask\t7fffffff",
  "\t\tgroup_mask\t00000000",
  "\t\teveryone_mask\t00000000",
  "\t\tnext_owner_mask\t00082000",
  `\t\tcreator_id\t${ME}`,
  `\t\towner_id\t${ME}`,
  `\t\tlast_owner_id\t${NULL_UUID}`,
  `\t\tgroup_id\t${NULL_UUID}`,
  "\t}",
  "\tsale_info\t0",
  "\t{",
  "\t\tsale_type\tnot",
  "\t\tsale_price\t10",
  "\t}",
  "type 1",
  "parameters 3",
  "108 0",
  "110 0.5",
  "111 -0.25",
  "textures 4",
  `0 ${TEX_A}`,
  `5 ${TEX_B.toUpperCase()}`,
  "6 c228d1cf-4b5d-4ba8-84f4-899a0796aa97",
  `7 ${TEX_A}`,
  "",
].join("\n");

test("wearable: parse parameters and textures", () => {
  const w = parseWearable(WEARABLE);
  assert.equal(w.version, 22);
  assert.equal(w.name, "My Skin");
  assert.equal(w.type, 1);
  assert.equal(w.params.get(110), 0.5);
  assert.equal(w.params.get(111), -0.25);
  assert.equal(w.textures.size, 4);
  assert.equal(w.textures.get(5), TEX_B); // lower-cased
  assert.throws(() => parseWearable("hello"), /Not a wearable/);
});

test("wearable asset text is written as it is read", async () => {
  const { wearableText } = await import("../client/src/session/asset-text.js");
  const text = wearableText({ name: "Ink|\nwork", description: "on the leg", type: 14, params: new Map([[1073, 0.25], [1071, 1]]), textures: new Map([[28, TEX_A.toUpperCase()]]) });
  const w = parseWearable(text);
  assert.deepEqual([w.version, w.name, w.description, w.type], [22, "Ink work", "on the leg", 14]);
  assert.deepEqual([...w.params], [[1071, 1], [1073, 0.25]]);
  assert.deepEqual([...w.textures], [[28, TEX_A]]);
  assert.equal(parseWearable(WEARABLE).description, "", "a wearable text without a description line");
});

test("task inventory file", () => {
  const txt = `\tinv_object\t0
\t{
\t\tobj_id\t${OTHER}
\t\tparent_id\t${NULL_UUID}
\t\ttype\tcategory
\t\tname\tContents|
\t}
\tinv_item\t0
\t{
\t\titem_id\t99999999-0000-0000-0000-000000000001
\t\tparent_id\t${OTHER}
\tpermissions 0
\t{
\t\tbase_mask\t7fffffff
\t\towner_mask\t7fffffff
\t\tgroup_mask\t00000000
\t\teveryone_mask\t00000000
\t\tnext_owner_mask\t0008e000
\t\tcreator_id\t${ME}
\t\towner_id\t${ME}
\t\tlast_owner_id\t${NULL_UUID}
\t\tgroup_id\t${NULL_UUID}
\t}
\t\tasset_id\t88888888-0000-0000-0000-000000000001
\t\ttype\tlsltext
\t\tinv_type\tscript
\t\tflags\t00000000
\tsale_info\t0
\t{
\t\tsale_type\tnot
\t\tsale_price\t10
\t}
\t\tname\tResize script|
\t\tdesc\t2026-01-01 12:00:00 note|
\t\tcreation_date\t1700000000
\t}
`;
  const items = parseTaskInventory(txt);
  assert.equal(items.length, 1);
  const it = items[0];
  assert.equal(it.type, 10);
  assert.equal(it.name, "Resize script");
  assert.equal(it.desc, "2026-01-01 12:00:00 note");
  assert.equal(it.creator, ME);
  assert.equal(it.nextOwnerMask, 0x8e000);
});

test("legacy upload: asset id and Xfer packets", async () => {
  const agent = { agentId: ME, sessionId: OTHER, secureSessionId: "33333333-3333-3333-3333-333333333333" };
  const sent = [];
  const region = { circuit: { send: (name, blocks) => sent.push({ name, blocks }) } };
  const tr = new Transfers(agent);
  const data = new Uint8Array(2500).map((_, i) => i & 0xff);
  const p = tr.uploadAsset(region, 13, data);
  const req = sent.shift();
  assert.equal(req.name, "AssetUploadRequest");
  assert.equal(req.blocks.AssetBlock.AssetData.length, 0); // too big to go inline
  const assetId = assetIdFor(req.blocks.AssetBlock.TransactionID, agent.secureSessionId);
  // the simulator pulls it over Xfer
  tr.handleMessage("RequestXfer", { XferID: [{ ID: 42n, VFileID: assetId, VFileType: 13 }] }, region);
  const got = [];
  for (let n = 0; n < 10 && sent.length; n++) {
    const pkt = sent.shift();
    assert.equal(pkt.name, "SendXferPacket");
    got.push(pkt.blocks);
    tr.handleMessage("ConfirmXferPacket", { XferID: [{ ID: 42n, Packet: pkt.blocks.XferID.Packet & 0x7fffffff }] }, region);
  }
  assert.equal(got.length, 3);
  assert.ok(got[2].XferID.Packet & 0x80000000);
  const first = got[0].DataPacket.Data;
  assert.equal(new DataView(first.buffer, first.byteOffset).getUint32(0, true), 2500);
  const joined = new Uint8Array([...first.subarray(4), ...got[1].DataPacket.Data, ...got[2].DataPacket.Data]);
  assert.deepEqual(joined, data);
  tr.handleMessage("AssetUploadComplete", { AssetBlock: [{ UUID: assetId, Type: 13, Success: true }] });
  const res = await p;
  assert.equal(res.assetId, assetId);
  assert.equal(res.transactionId, req.blocks.AssetBlock.TransactionID);
  // md5 of the 32 raw bytes, formatted as a uuid
  assert.match(assetId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("task inventory file arrives over Xfer", async () => {
  const sent = [];
  const region = { circuit: { send: (name, blocks) => sent.push({ name, blocks }) } };
  const tr = new Transfers({ agentId: ME, sessionId: OTHER });
  const p = tr.requestTaskInventory(region, { fullId: OTHER, localId: 7 }, 2000);
  assert.equal(sent.shift().name, "RequestTaskInventory");
  tr.handleMessage("ReplyTaskInventory", { InventoryData: [{ TaskID: OTHER, Serial: 1, Filename: new TextEncoder().encode("inv.tmp\0") }] }, region);
  await new Promise((r) => setTimeout(r, 0));
  const rx = sent.shift();
  assert.equal(rx.name, "RequestXfer");
  const id = rx.blocks.XferID.ID;
  const body = new TextEncoder().encode("hello task");
  const first = new Uint8Array(4 + body.length);
  new DataView(first.buffer).setUint32(0, body.length, true);
  first.set(body, 4);
  tr.handleMessage("SendXferPacket", { XferID: [{ ID: id, Packet: 0x80000000 }], DataPacket: [{ Data: first }] }, region);
  assert.equal(await p, "hello task");
  assert.equal(sent.shift().name, "ConfirmXferPacket");
});
