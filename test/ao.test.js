import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage ??= { _m: new Map(), getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };
const { AOEngine, ANIM } = await import("../client/src/session/ao.js");
const { ASSET } = await import("../client/src/session/inventory.js");

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/** A minimal inventory with the Firestorm AO layout. */
function fakeAgent() {
  localStorage._m.clear(); // the AO remembers on/off per account
  const folders = new Map(), items = new Map(), children = new Map();
  const kids = (id) => children.get(id) || (children.set(id, { folders: new Set(), items: new Set() }), children.get(id));
  const folder = (parent, name) => {
    const id = uid();
    folders.set(id, { id, parent, name, loaded: true });
    if (parent) kids(parent).folders.add(id);
    return id;
  };
  const anim = (parent, name, desc = "") => {
    const orig = uid(), asset = uid(), link = uid();
    items.set(orig, { id: orig, type: ASSET.ANIMATION, name, desc: "", assetId: asset, parent: null });
    items.set(link, { id: link, type: ASSET.LINK, name, desc, assetId: orig, parent });
    kids(parent).items.add(link);
    return asset;
  };
  const renamed = [];
  const inventory = { root: null, folders, items, kids, fetch: async () => {}, fetchItems: async () => {}, renameFolder: (id, name) => renamed.push([id, name]) };
  inventory.root = folder(null, "My Inventory");
  const sent = [];
  const agent = {
    agentId: "aaaaaaaa-0000-4000-8000-000000000001",
    sessionId: "s",
    inventory,
    region: { objects: new Map(), byUuid: new Map(), circuit: { send: (name, b) => sent.push(`${b.AnimationList[0].StartAnim ? "start" : "stop"} ${b.AnimationList[0].AnimID}`) } },
  };
  return { agent, folder, anim, sent, renamed };
}

test("AO: reads Firestorm #AO sets and overrides stand/walk", async () => {
  const { agent, folder, anim, sent } = fakeAgent();
  const fsRoot = folder(agent.inventory.root, "#Firestorm");
  const ao = folder(fsRoot, "#AO");
  const set = folder(ao, "Daily:SO:SM");
  const stand = folder(set, "Standing:CT30.00:CY");
  const s2 = anim(stand, "stand B", "1");
  const s1 = anim(stand, "stand A", "0");
  const walk = folder(set, "Walk.N"); // ZHAO name works too
  const w1 = anim(walk, "walk", "0");
  folder(set, "Not A State"); // ignored

  const engine = new AOEngine(agent);
  await engine.load();
  assert.equal(engine.sets.length, 1);
  const cur = engine.current;
  assert.equal(cur.name, "Daily");
  assert.ok(cur.sitOverride && cur.smart && !cur.dmStand);
  const st = cur.states[0];
  assert.equal(st.name, "Standing");
  assert.ok(st.cycle);
  assert.equal(st.cycleTime, 30);
  assert.deepEqual(st.steps.map((s) => s.name), ["stand A", "stand B"], "sorted by description");

  // simulator reports the default stand: the AO starts its own instead
  engine.handleSelfAnimations([ANIM.STAND]);
  assert.ok(engine.isOverridden(ANIM.STAND));
  const startedStand = sent.filter((x) => x.startsWith("start")).map((x) => x.slice(6));
  assert.ok(startedStand.includes(s1) || startedStand.includes(s2));
  sent.length = 0;

  // walk: the stand override stops, the walk override starts
  engine.handleSelfAnimations([ANIM.WALK]);
  assert.ok(sent.includes(`start ${w1}`));
  assert.ok(sent.some((x) => x === `stop ${s1}` || x === `stop ${s2}`));
  assert.ok(!engine.isOverridden(ANIM.STAND) && engine.isOverridden(ANIM.WALK));
  sent.length = 0;

  // manual next/previous on the stand
  engine.handleSelfAnimations([ANIM.STAND]);
  const before = engine.status().animation;
  engine.cycle("next");
  assert.notEqual(engine.status().animation, before);

  // disabling gives the default motion back
  sent.length = 0;
  engine.enable(false);
  assert.ok(sent.includes(`start ${ANIM.STAND}`));
  assert.ok(!engine.isOverridden(ANIM.STAND));
  engine.stopEverything();
});

test("AO: sits only with Override sits; options save in the folder name", async () => {
  const { agent, folder, anim, sent, renamed } = fakeAgent();
  const ao = folder(folder(agent.inventory.root, "#Firestorm"), "#AO");
  const set = folder(ao, "Plain");
  const sit = anim(folder(set, "Sitting"), "sit", "0");
  const engine = new AOEngine(agent);
  await engine.load();
  engine.handleSelfAnimations([ANIM.SIT]);
  assert.ok(!sent.includes(`start ${sit}`), "sit override is off by default");
  engine.setOption("sitOverride", true);
  assert.deepEqual(renamed.at(-1), [set, "Plain:SO"]);
  assert.ok(sent.includes(`start ${sit}`), "turning it on takes over the current sit");
  engine.stopEverything();
});

test("AO: no #AO folder is not an error", async () => {
  const { agent } = fakeAgent();
  const engine = new AOEngine(agent);
  await engine.load();
  assert.equal(engine.folderId, null);
  assert.equal(engine.sets.length, 0);
  engine.handleSelfAnimations([ANIM.STAND]);
  assert.ok(!engine.isOverridden(ANIM.STAND));
});
