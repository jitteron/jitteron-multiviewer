// Parcels of a region: borders from the overlay, the scan that learns every
// parcel, and what the MCP interface's region_info tells.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../client/src/session/agent.js";
import { CELLS, OVERLAY, applyOverlay, recordParcel, parcelAt, parcelBorders, overlayPieces, ownershipAt, flagNames } from "../client/src/world/parcels.js";

const N = CELLS * CELLS;
// A region of three parcels: west half (1), north-east quarter (2), south-east quarter (3)
const owner = (x, y) => (x < 32 ? 1 : y >= 32 ? 2 : 3);
function overlay() {
  const ov = new Uint8Array(N);
  for (let y = 0; y < CELLS; y++) {
    for (let x = 0; x < CELLS; x++) {
      let v = owner(x, y) === 3 ? OVERLAY.FOR_SALE : OVERLAY.OWNED;
      if (x > 0 && owner(x - 1, y) !== owner(x, y)) v |= OVERLAY.WEST_LINE;
      if (y > 0 && owner(x, y - 1) !== owner(x, y)) v |= OVERLAY.SOUTH_LINE;
      ov[y * CELLS + x] = v;
    }
  }
  return ov;
}
function bitmap(id) {
  const bm = new Uint8Array(N / 8);
  for (let i = 0; i < N; i++) if (owner(i % CELLS, Math.floor(i / CELLS)) === id) bm[i >> 3] |= 1 << (i & 7);
  return bm;
}
const answer = (id, seq = -61000) => ({ ParcelData: [{ SequenceID: seq, LocalID: id, Name: `Plot ${id}`, Desc: "", Area: id === 1 ? 32768 : 16384, OwnerID: "bbbbbbbb-0000-0000-0000-000000000002", IsGroupOwned: false, ParcelFlags: Uint8Array.from([0, 0, 0, 0x41]), SalePrice: id === 3 ? 500 : 0, TotalPrims: 10, MaxPrims: 100, AABBMin: [id === 1 ? 0 : 128, id === 2 ? 128 : 0, 0], AABBMax: [id === 1 ? 128 : 256, id === 3 ? 128 : 256, 50], Bitmap: bitmap(id) }] });
const sendOverlay = (region) => {
  const ov = overlay();
  for (let s = 0; s < 4; s++) applyOverlay(region, s, ov.subarray(s * 1024, (s + 1) * 1024));
};

test("the overlay gives the borders, joined along each line, and the pieces of land", () => {
  const region = {};
  sendOverlay(region);
  assert.equal(region.overlayComplete, true);
  assert.deepEqual(parcelBorders(region), [128, 0, 128, 256, 128, 128, 256, 128]);
  assert.deepEqual(overlayPieces(region).length, 3);
  assert.equal(ownershipAt(region, 200, 20), "for sale");
  assert.equal(parcelAt(region, 10, 10), null, "not asked yet");
});

test("a parcel's answer says which squares are its own, and where its name goes", () => {
  const region = {};
  const p = recordParcel(region, answer(2).ParcelData[0]);
  assert.equal(p.cells, 32 * 32);
  assert.equal(parcelAt(region, 200, 200), p);
  assert.equal(parcelAt(region, 200, 20), null);
  assert.equal(parcelAt(region, p.label[0], p.label[1]), p, "the name is inside it");
  assert.deepEqual(flagNames(p.flags), ["fly", "build"], "flags as four bytes from the event queue");
  // without an overlay the borders come from the squares known
  recordParcel(region, answer(3).ParcelData[0]);
  assert.deepEqual(parcelBorders(region), [128, 128, 256, 128]);
});

test("scanning asks once for each piece of land and learns the whole region", async () => {
  const a = new Agent();
  a.agentId = "aaaaaaaa-0000-0000-0000-000000000001";
  const asked = [];
  const region = { handle: 1n, size: 256 };
  region.circuit = {
    send(name, m) {
      assert.equal(name, "ParcelPropertiesRequest");
      const d = m.ParcelData;
      asked.push([d.West, d.South]);
      setTimeout(() => a.applyParcelProperties(region, answer(owner(d.West / 4, d.South / 4), d.SequenceID)), 2);
    },
  };
  a.regions.set("1", region);
  a.region = region;
  sendOverlay(region);
  let told = 0;
  a.on("parcels", () => told++);
  assert.equal(await a.scanParcels(region), true);
  assert.equal(asked.length, 3);
  assert.equal(region.parcels.size, 3);
  assert.equal(parcelAt(region, 5, 250).name, "Plot 1");
  assert.equal(told, 1, "the map is told once, when the scan is done");
  assert.equal(a.parcel, undefined, "a scan's answers are not the agent's own parcel");
  // kept for a while; asked again when told to
  await a.scanParcels(region);
  assert.equal(asked.length, 3);
  await a.scanParcels(region, { maxAgeMs: 0 });
  assert.equal(asked.length, 6);
});

test("without an overlay every unknown square is asked about in turn", async () => {
  const a = new Agent();
  const region = { handle: 2n, size: 256 };
  let n = 0;
  region.circuit = { send: (name, m) => (n++, setTimeout(() => a.applyParcelProperties(region, answer(owner(m.ParcelData.West / 4, m.ParcelData.South / 4), m.ParcelData.SequenceID)), 1)) };
  a.regions.set("2", region);
  assert.equal(await a.scanParcels(region), true);
  assert.equal(n, 3);
});
