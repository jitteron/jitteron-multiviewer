// The build tools' messages (General and Features tabs, contents, land impact)
// and the light and flexible-path encodings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Builder, PERM, PERM_FIELD, encodeLight, encodeFlexible, decodeFlexible } from "../client/src/session/build.js";
import { EP_FLEXIBLE, EP_LIGHT } from "../client/src/world/objects.js";

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const OBJ = "bbbbbbbb-0000-4000-8000-000000000002";

function fake(caps = {}, capReply = {}) {
  const sent = [], posts = [];
  const region = { caps, circuit: { send: (name, blocks) => sent.push({ name, blocks }) } };
  const agent = {
    agentId: ME, sessionId: "ssssssss-0000-4000-8000-000000000001", region,
    on: () => () => {},
    caps: { llsd: async (url, body) => (posts.push({ url, body }), capReply) },
    transfers: { requestTaskInventory: async () => TASK_INV },
  };
  return { b: new Builder(agent), region, sent, posts };
}

const TASK_INV = `\tinv_object\t0
\t{
\t\tobj_id\t${OBJ}
\t\tparent_id\t00000000-0000-0000-0000-000000000000
\t\ttype\tcategory
\t\tname\tContents|
\t}
\tinv_item\t0
\t{
\t\titem_id\tcccccccc-0000-4000-8000-000000000003
\t\tparent_id\t${OBJ}
\tpermissions 0
\t{
\t\tbase_mask\t7fffffff
\t\towner_mask\t7fffffff
\t\tgroup_mask\t00000000
\t\teveryone_mask\t00000000
\t\tnext_owner_mask\t00082000
\t\tcreator_id\t${ME}
\t\towner_id\t${ME}
\t}
\t\tasset_id\tdddddddd-0000-4000-8000-000000000004
\t\ttype\tlsltext
\t\tinv_type\tscript
\t\tflags\t00000000
\t\tname\tDoor script|
\t\tdesc\t|
\t\tcreation_date\t1700000000
\t}
`;

test("permissions, sale, click action, group and search go to the selected prims", () => {
  const { b, region, sent } = fake();
  b.setPermissions(region, [5, 6], PERM_FIELD.NEXT_OWNER, false, PERM.COPY);
  assert.equal(sent[0].name, "ObjectPermissions");
  assert.deepEqual(sent[0].blocks.ObjectData, [
    { ObjectLocalID: 5, Field: 0x10, Set: 0, Mask: 0x8000 },
    { ObjectLocalID: 6, Field: 0x10, Set: 0, Mask: 0x8000 },
  ]);
  b.setSale(region, [5], 2, 25);
  assert.deepEqual(sent[1].blocks.ObjectData, [{ LocalID: 5, SaleType: 2, SalePrice: 25 }]);
  b.setClickAction(region, [5], 1);
  assert.deepEqual(sent[2].blocks.ObjectData, [{ ObjectLocalID: 5, ClickAction: 1 }]);
  b.setGroup(region, [5], OBJ);
  assert.equal(sent[3].blocks.AgentData.GroupID, OBJ);
  b.setIncludeInSearch(region, [5], true);
  assert.deepEqual(sent[4].blocks.ObjectData, [{ ObjectLocalID: 5, IncludeInSearch: true }]);
});

test("light: colour bytes with intensity as alpha, then radius, cutoff, falloff", () => {
  const bytes = encodeLight({ color: [1, 0.5, 0], intensity: 0.8, radius: 12, falloff: 0.5 });
  assert.equal(bytes.length, 16);
  assert.deepEqual([...bytes.subarray(0, 4)], [255, 128, 0, 204]);
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getFloat32(4, true), 12);
  assert.equal(dv.getFloat32(12, true), 0.5);
  const { b, region, sent } = fake();
  b.setLight(region, 7, { radius: 5 });
  assert.equal(sent[0].blocks.ObjectData[0].ParamType, EP_LIGHT);
  assert.equal(sent[0].blocks.ObjectData[0].ParamInUse, true);
  b.setLight(region, 7, null);
  assert.equal(sent[1].blocks.ObjectData[0].ParamInUse, false);
  assert.equal(sent[1].blocks.ObjectData[0].ParamSize, 0);
});

test("flexible path: round trip, and the path becomes flexible and back", () => {
  const flex = { softness: 3, gravity: -2.5, drag: 1.5, wind: 0.5, tension: 2, force: [0, 0, -1] };
  const back = decodeFlexible(encodeFlexible(flex));
  assert.equal(back.softness, 3);
  assert.equal(back.tension, 2);
  assert.equal(back.drag, 1.5);
  assert.equal(back.gravity, -2.5);
  assert.equal(back.wind, 0.5);
  assert.deepEqual(back.force, [0, 0, -1]);
  const { b, region, sent } = fake();
  const vp = { pathCurve: 0x10, profileCurve: 0x01, pathBegin: 0, pathEnd: 1, pathScaleX: 1, pathScaleY: 1, pathShearX: 0, pathShearY: 0, pathTwist: 0, pathTwistBegin: 0, pathRadiusOffset: 0, pathTaperX: 0, pathTaperY: 0, pathRevolutions: 1, pathSkew: 0, profileBegin: 0, profileEnd: 1, profileHollow: 0 };
  b.setFlexible(region, 9, flex, vp);
  assert.deepEqual(sent.map((m) => m.name), ["ObjectShape", "ObjectExtraParams"]);
  assert.equal(sent[0].blocks.ObjectData[0].PathCurve, 0x80);
  assert.equal(sent[1].blocks.ObjectData[0].ParamType, EP_FLEXIBLE);
  b.setFlexible(region, 9, null, { ...vp, pathCurve: 0x80 });
  assert.equal(sent[2].blocks.ObjectData[0].PathCurve, 0x10);
  assert.equal(sent[3].blocks.ObjectData[0].ParamInUse, false);
});

test("contents: the object's items without its own folder; copy and delete", async () => {
  const { b, region, sent } = fake();
  const items = await b.contents(region, { fullId: OBJ, localId: 3 });
  assert.equal(items.length, 1);
  assert.equal(items[0].name, "Door script");
  b.copyContent(region, 3, items[0].itemId);
  assert.equal(sent[0].name, "MoveTaskInventory");
  assert.equal(sent[0].blocks.InventoryData.ItemID, items[0].itemId);
  b.removeContent(region, 3, items[0].itemId);
  assert.equal(sent[1].name, "RemoveTaskInventory");
});

test("land impact from GetObjectCost; nothing where the grid has no such cap", async () => {
  assert.deepEqual(await fake().b.costs(null, [OBJ]), {});
  const { b, region, posts } = fake({ GetObjectCost: "https://cap/cost" }, { [OBJ]: { linked_set_resource_cost: 3.2, linked_set_physics_cost: 1.5, streaming_cost: 2, simulation_cost: 0.5 } });
  const c = await b.costs(region, [OBJ]);
  assert.equal(posts[0].url, "https://cap/cost");
  assert.equal(c[OBJ].landImpact, 3.2);
  assert.equal(c[OBJ].physics, 1.5);
});
