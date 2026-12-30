import { test } from "node:test";
import assert from "node:assert/strict";
import { Inventory, ASSET, FOLDER } from "../client/src/session/inventory.js";

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/** An inventory whose Current Outfit folder links `objects` (by name); `attached` names are already on the avatar. */
function setup(objects, attached) {
  const sent = [];
  const region = { objects: new Map(), caps: {}, circuit: { send: (name, b) => sent.push({ name, b }) } };
  const agent = { agentId: uid(), sessionId: uid(), selfLocalId: 7, region, log() {} };
  const inv = new Inventory(agent);
  inv.cof = uid();
  inv.putFolder({ id: inv.cof, parent: uid(), name: "Current Outfit", type: FOLDER.CURRENT_OUTFIT });
  inv.ensureCof = async () => {};
  const items = {};
  for (const name of objects) {
    const it = { id: uid(), parent: uid(), name, desc: "", type: ASSET.OBJECT, invType: 6, flags: 0, assetId: uid() };
    inv.putItem(it);
    inv.putItem({ id: uid(), parent: inv.cof, name, type: ASSET.LINK, invType: 6, assetId: it.id });
    items[name] = it;
  }
  // a clothing link is not an attachment
  const shirt = { id: uid(), parent: uid(), name: "shirt", type: ASSET.CLOTHING, invType: 18, flags: 4, assetId: uid() };
  inv.putItem(shirt);
  inv.putItem({ id: uid(), parent: inv.cof, name: "shirt", type: ASSET.LINK, invType: 18, assetId: shirt.id });
  let local = 100;
  for (const name of attached) region.objects.set(++local, { localId: local, parentId: 7, nameValues: { AttachItemID: items[name].id } });
  return { inv, sent, items, region };
}

test("outfit: objects linked from the Current Outfit folder but not attached are attached at login", async () => {
  const { inv, sent, items } = setup(["body", "head", "shorts", "boots"], ["body", "head"]);
  const done = await inv.attachOutfitAtLogin({ settleMs: 0, stepMs: 1 });
  assert.deepEqual(done.map((it) => it.name), ["shorts", "boots"]);
  assert.deepEqual(sent.map((m) => m.name), ["RezSingleAttachmentFromInv", "RezSingleAttachmentFromInv"]);
  assert.equal(sent[0].b.ObjectData.ItemID, items.shorts.id);
  assert.equal(sent[0].b.ObjectData.AttachmentPt & 0x80, 0x80, "added, not replacing what is already on that point");
});

test("outfit: waits for the restored attachments before deciding what is missing", async () => {
  const { inv, sent, items, region } = setup(["body", "shorts"], []);
  // the simulator's own restore arrives while we wait
  setTimeout(() => region.objects.set(500, { localId: 500, parentId: 7, nameValues: { AttachItemID: items.body.id } }), 15);
  const done = await inv.attachOutfitAtLogin({ settleMs: 40, stepMs: 5, maxWaitMs: 2000 });
  assert.deepEqual(done.map((it) => it.name), ["shorts"]);
  assert.equal(sent.length, 1);
});

test("outfit: nothing is sent when everything is already worn", async () => {
  const { inv, sent } = setup(["body"], ["body"]);
  assert.deepEqual(await inv.attachOutfitAtLogin({ settleMs: 0, stepMs: 1 }), []);
  assert.equal(sent.length, 0);
});

// ---- My Outfits ---------------------------------------------------------------
/** A logged-in inventory with a Current Outfit folder, worn shape, shirt and hat, and My Outfits. */
function outfitSetup({ myOutfits = true } = {}) {
  const sent = [];
  const region = { objects: new Map(), caps: {}, circuit: { send: (name, b) => sent.push({ name, b }) } };
  const agent = { agentId: uid(), sessionId: uid(), selfLocalId: 7, region, log() {}, emit() {} };
  const inv = new Inventory(agent);
  inv.root = uid();
  inv.putFolder({ id: inv.root, parent: "00000000-0000-0000-0000-000000000000", name: "My Inventory", type: FOLDER.ROOT });
  inv.cof = uid();
  inv.putFolder({ id: inv.cof, parent: inv.root, name: "Current Outfit", type: FOLDER.CURRENT_OUTFIT });
  if (myOutfits) {
    inv.myOutfits = uid();
    inv.putFolder({ id: inv.myOutfits, parent: inv.root, name: "My Outfits", type: FOLDER.MY_OUTFITS });
  }
  inv.ensureCof = async () => {};
  inv.fetch = async () => {};
  inv.fetchTree = async () => {};
  inv.rebake = async () => {};
  inv.fetchedItems = [];
  inv.fetchItems = async (ids) => {
    inv.fetchedItems.push(...ids);
    for (const id of ids) if (inv.pending?.has(id)) inv.putItem(inv.pending.get(id));
  };
  const stuff = uid();
  const make = (name, type, flags = 0, invType = type === ASSET.OBJECT ? 6 : 18) => {
    const it = { id: uid(), parent: stuff, name, desc: "", type, invType, flags, assetId: uid() };
    inv.putItem(it);
    return it;
  };
  const wear = (it) => inv.putItem({ id: uid(), parent: inv.cof, name: it.name, type: ASSET.LINK, invType: it.invType, assetId: it.id });
  let local = 100;
  const attach = (it) => region.objects.set(++local, { localId: local, parentId: 7, state: 0, nameValues: { AttachItemID: it.id } });
  const shape = make("shape", ASSET.BODYPART, 0);
  const shirt = make("shirt", ASSET.CLOTHING, 4);
  const hat = make("hat", ASSET.OBJECT);
  for (const it of [shape, shirt, hat]) wear(it);
  attach(hat);
  inv.refreshWorn();
  return { inv, sent, make, items: { shape, shirt, hat }, region };
}

const links = (sent, folder) => sent.filter((m) => m.name === "LinkInventoryItem" && m.b.InventoryBlock.FolderID === folder).map((m) => m.b.InventoryBlock);
const removedIds = (sent) => sent.filter((m) => m.name === "RemoveInventoryItem").flatMap((m) => m.b.InventoryData.map((d) => d.ItemID));

test("outfits: Save as makes an outfit in My Outfits linking everything worn, and it becomes the worn outfit", async () => {
  const { inv, sent, items } = outfitSetup();
  const id = await inv.saveOutfit("Friday");
  const create = sent.find((m) => m.name === "CreateInventoryFolder").b.FolderData;
  assert.equal(create.FolderID, id);
  assert.equal(create.ParentID, inv.myOutfits);
  assert.equal(create.Type, FOLDER.OUTFIT);
  const l = links(sent, id);
  assert.deepEqual(l.map((b) => b.OldItemID).sort(), [items.shape.id, items.shirt.id, items.hat.id].sort());
  assert.ok(l.every((b) => b.Type === ASSET.LINK));
  const base = links(sent, inv.cof);
  assert.equal(base.length, 1);
  assert.equal(base[0].Type, ASSET.LINK_FOLDER);
  assert.equal(base[0].InvType, 8);
  assert.equal(base[0].OldItemID, id);
  // the simulator's answer: the folder link lands in the Current Outfit folder
  inv.putItem({ id: uid(), parent: inv.cof, name: "Friday", type: ASSET.LINK_FOLDER, invType: 8, assetId: id });
  assert.equal(inv.currentOutfit().name, "Friday");
  assert.deepEqual((await inv.listOutfits()).map((f) => f.name), ["Friday"]);
});

test("outfits: Save as without a My Outfits folder creates it first", async () => {
  const { inv, sent } = outfitSetup({ myOutfits: false });
  const id = await inv.saveOutfit("First");
  const made = sent.filter((m) => m.name === "CreateInventoryFolder").map((m) => m.b.FolderData);
  assert.equal(made[0].Type, FOLDER.MY_OUTFITS);
  assert.equal(made[0].ParentID, inv.root);
  assert.equal(made[1].ParentID, made[0].FolderID);
  assert.equal(inv.myOutfits, made[0].FolderID);
  assert.equal(inv.folders.get(id).parent, inv.myOutfits);
});

test("outfits: wearing one swaps clothing and attachments, keeps body parts, fetches link targets and records it", async () => {
  const { inv, sent, make, items } = outfitSetup();
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Beach", type: FOLDER.OUTFIT });
  const shorts = make("shorts", ASSET.CLOTHING, 5);
  const boots = make("boots", ASSET.OBJECT);
  const bag = make("bag", ASSET.OBJECT);
  // the outfit links to them; the bag's record isn't loaded yet
  inv.pending = new Map([[bag.id, { ...bag }]]);
  inv.removeItemLocal(bag.id);
  for (const it of [shorts, boots, bag]) inv.putItem({ id: uid(), parent: outfit, name: it.name, type: ASSET.LINK, invType: it.invType, assetId: it.id });
  // an older outfit link in the Current Outfit folder
  const oldBase = uid();
  inv.putItem({ id: oldBase, parent: inv.cof, name: "Old", type: ASSET.LINK_FOLDER, invType: 8, assetId: uid() });
  await inv.wearOutfit(outfit);
  assert.deepEqual(inv.fetchedItems, [bag.id]);
  // the hat isn't in the outfit: detached; the shirt's link goes; the shape stays
  assert.ok(sent.some((m) => m.name === "DetachAttachmentIntoInv" && m.b.ObjectData.ItemID === items.hat.id));
  assert.ok(removedIds(sent).includes(oldBase), "the old outfit link is replaced");
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shirt.id).length, 0);
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shape.id).length, 1);
  // boots and bag are added (several attachments may share a point), shorts linked
  const rez = sent.filter((m) => m.name === "RezSingleAttachmentFromInv").map((m) => m.b.ObjectData);
  assert.deepEqual(rez.map((o) => o.ItemID).sort(), [boots.id, bag.id].sort());
  assert.ok(rez.every((o) => o.AttachmentPt & 0x80));
  assert.ok(links(sent, inv.cof).some((b) => b.OldItemID === shorts.id));
  const base = links(sent, inv.cof).filter((b) => b.Type === ASSET.LINK_FOLDER);
  assert.deepEqual(base.map((b) => b.OldItemID), [outfit]);
});

test("outfits: adding one keeps what you wear and doesn't change the worn outfit", async () => {
  const { inv, sent, make, items } = outfitSetup();
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Jacket", type: FOLDER.OUTFIT });
  const jacket = make("jacket", ASSET.CLOTHING, 8);
  inv.putItem({ id: uid(), parent: outfit, name: "jacket", type: ASSET.LINK, invType: 18, assetId: jacket.id });
  await inv.wearOutfit(outfit, { replace: false });
  assert.ok(!sent.some((m) => m.name === "DetachAttachmentIntoInv"));
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shirt.id).length, 1);
  assert.ok(links(sent, inv.cof).some((b) => b.OldItemID === jacket.id));
  assert.ok(!links(sent, inv.cof).some((b) => b.Type === ASSET.LINK_FOLDER));
});

test("outfits: Save updates the worn outfit's links to what you wear now", async () => {
  const { inv, sent, make, items } = outfitSetup();
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Daily", type: FOLDER.OUTFIT });
  const scarf = make("scarf", ASSET.CLOTHING, 4);
  const staleLink = uid();
  inv.putItem({ id: staleLink, parent: outfit, name: "scarf", type: ASSET.LINK, invType: 18, assetId: scarf.id });
  inv.putItem({ id: uid(), parent: outfit, name: "shirt", type: ASSET.LINK, invType: 18, assetId: items.shirt.id });
  const own = make("kept notecard", ASSET.NOTECARD);
  inv.moveItem(own.id, outfit);
  sent.length = 0;
  await inv.updateOutfit(outfit);
  assert.deepEqual(removedIds(sent), [staleLink]);
  assert.deepEqual(links(sent, outfit).map((b) => b.OldItemID).sort(), [items.shape.id, items.hat.id].sort());
  assert.ok(inv.items.has(own.id), "items kept in the folder itself stay");
});

test("outfits: taking off the worn outfit takes off its clothing and attachments and forgets it", async () => {
  const { inv, sent, items } = outfitSetup();
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Now", type: FOLDER.OUTFIT });
  for (const it of Object.values(items)) inv.putItem({ id: uid(), parent: outfit, name: it.name, type: ASSET.LINK, invType: it.invType, assetId: it.id });
  inv.putItem({ id: uid(), parent: inv.cof, name: "Now", type: ASSET.LINK_FOLDER, invType: 8, assetId: outfit });
  assert.equal(inv.currentOutfit().id, outfit);
  await inv.takeOffOutfit(outfit);
  assert.ok(sent.some((m) => m.name === "DetachAttachmentIntoInv" && m.b.ObjectData.ItemID === items.hat.id));
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shirt.id).length, 0);
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shape.id).length, 1, "body parts stay on");
  assert.equal(inv.currentOutfit(), null);
});

test("outfits: deleting the worn outfit moves it to Trash and clears the outfit link", () => {
  const { inv, sent } = outfitSetup();
  inv.trash = uid();
  inv.putFolder({ id: inv.trash, parent: inv.root, name: "Trash", type: FOLDER.TRASH });
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Old", type: FOLDER.OUTFIT });
  inv.putItem({ id: uid(), parent: inv.cof, name: "Old", type: ASSET.LINK_FOLDER, invType: 8, assetId: outfit });
  inv.deleteOutfit(outfit);
  assert.equal(inv.folders.get(outfit).parent, inv.trash);
  assert.equal(inv.currentOutfit(), null);
  assert.ok(sent.some((m) => m.name === "MoveInventoryFolder"));
});

test("outfits: wearing one replaces everything worn, also attachments the Current Outfit folder doesn't list, and bakes once", async () => {
  const { inv, sent, make, items, region } = outfitSetup();
  const bakes = [];
  inv.rebake = async (x) => bakes.push(x);
  // worn from elsewhere: attached but not linked in the Current Outfit folder, its record not loaded yet
  const ring = make("ring", ASSET.OBJECT);
  inv.pending = new Map([[ring.id, { ...ring }]]);
  inv.removeItemLocal(ring.id);
  region.objects.set(900, { localId: 900, parentId: 7, state: 0, nameValues: { AttachItemID: ring.id } });
  const outfit = uid();
  inv.putFolder({ id: outfit, parent: inv.myOutfits, name: "Gym", type: FOLDER.OUTFIT });
  const top = make("top", ASSET.CLOTHING, 4); // a shirt: the old shirt's layer
  const skin = make("skin", ASSET.BODYPART, 1);
  for (const it of [top, skin]) inv.putItem({ id: uid(), parent: outfit, name: it.name, type: ASSET.LINK, invType: it.invType, assetId: it.id });
  const shirtLink = inv.cofLinksTo((l) => l.assetId === items.shirt.id)[0].id;
  await inv.wearOutfit(outfit);
  const detached = sent.filter((m) => m.name === "DetachAttachmentIntoInv").map((m) => m.b.ObjectData.ItemID);
  assert.deepEqual(detached.sort(), [items.hat.id, ring.id].sort());
  assert.equal(bakes.length, 1, "one bake for the whole change");
  assert.deepEqual(bakes[0].want.sort(), [top.id, skin.id].sort());
  assert.ok(bakes[0].gone.includes(shirtLink));
  assert.equal(inv.cofLinksTo((l) => l.assetId === items.shape.id).length, 1, "the shape stays: the outfit has none");
  // the outfit link is made before the bake, so the baked folder version has it
  const order = sent.map((m) => (m.name === "LinkInventoryItem" && m.b.InventoryBlock.Type === ASSET.LINK_FOLDER ? "base" : m.name));
  assert.ok(order.includes("base"));
});

test("outfits: the bake waits until the Current Outfit folder holds the new outfit", async () => {
  const sent = [];
  const handlers = new Set();
  // the grid answers each link with its callback id
  const send = (name, b) => {
    sent.push({ name, b });
    if (name === "LinkInventoryItem") setTimeout(() => [...handlers].forEach((fn) => fn({ id: uid(), parent: uid() }, { callbackId: b.InventoryBlock.CallbackID })), 1);
  };
  const region = { objects: new Map(), caps: { UpdateAvatarAppearance: "cap:appearance" }, circuit: { send } };
  const baked = [];
  const agent = {
    agentId: uid(), sessionId: uid(), selfLocalId: 7, region, log() {}, emit() {},
    on: (ev, fn) => (handlers.add(fn), () => handlers.delete(fn)),
    caps: { llsd: async (url, body) => baked.push({ url, ...body }) },
  };
  const inv = new Inventory(agent);
  inv.cof = uid();
  inv.putFolder({ id: inv.cof, parent: uid(), name: "Current Outfit", type: FOLDER.CURRENT_OUTFIT, version: 10 });
  const jeans = { id: uid(), parent: uid(), name: "jeans", desc: "", type: ASSET.CLOTHING, invType: 18, flags: 5, assetId: uid() };
  inv.putItem(jeans);
  inv.ensureCof = async () => {};
  // the grid answers the link at once, but its folder shows it only from the third read
  let reads = 0;
  inv.fetch = async () => {
    reads++;
    const f = inv.folders.get(inv.cof);
    if (reads >= 3 && !inv.cofLinksTo((l) => l.assetId === jeans.id).length) {
      inv.putItem({ id: uid(), parent: inv.cof, name: "jeans", type: ASSET.LINK, invType: 18, assetId: jeans.id });
      f.version = 11;
    }
  };
  const origRebake = inv.rebake.bind(inv);
  inv.rebake = (o) => origRebake({ ...o, stepMs: 1 });
  await inv.wear([jeans]);
  assert.equal(reads, 3);
  assert.deepEqual(baked, [{ url: "cap:appearance", cof_version: 11 }]);
});

// ---- saving a wearable ----------------------------------------------------------
test("wearable: saving puts the uploaded asset into the item, and a worn one gets a new outfit link", async () => {
  const listeners = new Set();
  const { inv, sent } = setup([], []);
  inv.agent.on = (ev, fn) => (listeners.add(fn), () => listeners.delete(fn));
  const shirt = [...inv.items.values()].find((it) => it.name === "shirt" && it.type === ASSET.CLOTHING);
  Object.assign(shirt, { ownerMask: 0x7fffffff, creator: uid(), owner: inv.agent.agentId, group: uid() });
  const TX = uid(), NEW = uid();
  const done = inv.updateItem(shirt, { name: "blouse", transactionId: TX, assetId: NEW });
  const m = sent.find((x) => x.name === "UpdateInventoryItem").b;
  assert.equal(m.AgentData.TransactionID, TX);
  assert.equal(m.InventoryData[0].TransactionID, TX);
  assert.equal(new TextDecoder().decode(m.InventoryData[0].Name).replace(/\0$/, ""), "blouse");
  assert.equal(shirt.assetId, NEW);
  // the grid's answer carries the callback id
  for (const fn of [...listeners]) fn(shirt, { callbackId: m.InventoryData[0].CallbackID });
  assert.equal(await done, shirt);
  assert.equal(listeners.size, 0);
  assert.throws(() => inv.updateItem({ ...shirt, id: uid(), ownerMask: 0x8000 }, { name: "x" }), /no-modify/);

  // worn: a new link is asked for and the old one removed, then the bake
  const baked = [];
  inv.rebake = async (o) => baked.push(o);
  const old = [...inv.items.values()].find((it) => it.type === ASSET.LINK && it.assetId === shirt.id).id;
  sent.length = 0;
  assert.equal(await inv.rewear(shirt), true);
  assert.deepEqual(sent.map((x) => x.name), ["LinkInventoryItem", "RemoveInventoryItem"]);
  assert.equal(sent[0].b.InventoryBlock.OldItemID, shirt.id);
  assert.deepEqual(baked, [{ want: [shirt.id], gone: [old] }]);
  // not worn any more: nothing to do
  assert.equal(await inv.rewear(shirt), false);
});
