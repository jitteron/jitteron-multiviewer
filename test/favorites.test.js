import { test } from "node:test";
import assert from "node:assert/strict";
import { Inventory, ASSET, FOLDER } from "../client/src/session/inventory.js";

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

function setup() {
  const sent = [];
  const region = { caps: {}, circuit: { send: (name, b) => sent.push({ name, b }) } };
  const agent = { agentId: uid(), sessionId: uid(), region, log() {}, emit() {} };
  const inv = new Inventory(agent);
  inv.root = uid();
  inv.putFolder({ id: inv.root, parent: uid(), name: "My Inventory", type: FOLDER.ROOT });
  const favs = uid();
  const f = inv.putFolder({ id: favs, parent: inv.root, name: "Favorites", type: FOLDER.FAVORITE });
  f.loaded = true; // no fetch needed
  return { inv, favs, sent };
}

test("favorites: landmarks and landmark links in the Favorites folder, by name; other items left out", async () => {
  const { inv, favs, sent } = setup();
  const lm = { id: uid(), parent: uid(), name: "Zeta Beach", type: ASSET.LANDMARK, invType: 3, assetId: uid() };
  inv.putItem(lm);
  inv.putItem({ id: uid(), parent: favs, name: "Zeta Beach", type: ASSET.LINK, invType: 3, assetId: lm.id });
  inv.putItem({ id: uid(), parent: favs, name: "alpha club", type: ASSET.LANDMARK, invType: 3, assetId: uid() });
  inv.putItem({ id: uid(), parent: favs, name: "a notecard", type: ASSET.NOTECARD, invType: 7, assetId: uid() });
  const list = await inv.favorites();
  assert.deepEqual(list.map((x) => x.name), ["alpha club", "Zeta Beach"]);
  inv.teleportToLandmark(list[1].item);
  assert.equal(sent[0].name, "TeleportLandmarkRequest");
  assert.equal(sent[0].b.Info.LandmarkID, lm.assetId, "a link teleports to its landmark's asset");
});

test("favorites: none without a Favorites folder", async () => {
  const inv = new Inventory({ agentId: uid(), sessionId: uid(), log() {} });
  assert.deepEqual(await inv.favorites(), []);
});
