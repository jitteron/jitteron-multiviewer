import { test } from "node:test";
import assert from "node:assert/strict";

const { Rlv, parseCommand, pointFromName, anonymName, RLV_VERSION_NUM } = await import("../client/src/session/rlv.js");
const { Inventory, ASSET } = await import("../client/src/session/inventory.js");

const ME = "00000000-0000-4000-8000-00000000000a";
const OBJ = "11111111-1111-4111-8111-111111111111";
const OBJ2 = "22222222-2222-4222-8222-222222222222";
const BOB = "33333333-3333-4333-8333-333333333333";
const ALICE = "44444444-4444-4444-8444-444444444444";

let n = 0;
const uid = () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/** An agent with just what RLV touches: chat out, events, a region with our attachments, an inventory. */
function fakeAgent() {
  const said = [];
  const sent = [];
  const listeners = new Map();
  const region = {
    handle: 1n,
    name: "Sandbox",
    originX: 0,
    originY: 0,
    objects: new Map(),
    byUuid: new Map(),
    getByUuid(id) {
      const l = this.byUuid.get(id);
      return l === undefined ? null : this.objects.get(l);
    },
  };
  const agent = {
    agentId: ME,
    status: "online",
    teleporting: false,
    region,
    regions: new Map([["1", region]]),
    names: new Map([[BOB, "Bob Builder"]]),
    selfLocalId: 1,
    position: [128, 128, 20],
    said,
    sent,
    sendChat: (text, channel) => said.push({ text, channel }),
    emit: (ev, ...a) => (listeners.get(ev) || []).forEach((f) => f(...a)),
    on: (ev, f) => (listeners.set(ev, [...(listeners.get(ev) || []), f]), () => {}),
    log: () => {},
    detachObject: (r, o, opts) => sent.push(["detach", o.localId, opts]),
    sit: (id, off, opts) => sent.push(["sit", id, opts]),
    stand: (opts) => sent.push(["stand", opts]),
    setFlying: (on) => sent.push(["fly", on]),
    flying: false,
  };
  const inv = new Inventory(agent);
  inv.send = (name, blocks) => sent.push([name, blocks]);
  inv.fetchTree = async () => {};
  inv.fetch = async () => {};
  inv.ensureCof = async () => {};
  inv.rebake = async () => {};
  agent.inventory = inv;
  const root = uid();
  inv.root = root;
  inv.putFolder({ id: root, parent: "00000000-0000-0000-0000-000000000000", name: "My Inventory", type: 8 });
  inv.cof = uid();
  inv.putFolder({ id: inv.cof, parent: root, name: "Current Outfit", type: 46 });
  const folder = (parent, name) => {
    const id = uid();
    inv.putFolder({ id, parent, name, type: -1 });
    return id;
  };
  const item = (parent, name, type, flags = 0) => {
    const id = uid();
    inv.putItem({ id, parent, name, type, flags, assetId: uid(), invType: type === ASSET.OBJECT ? 6 : 18 });
    return inv.items.get(id);
  };
  const shared = folder(root, "#RLV");
  const outfits = folder(shared, "Outfits");
  const red = folder(outfits, "Red dress");
  folder(outfits, ".hidden");
  const collar = folder(shared, "Collar");
  const items = {
    dress: item(red, "Dress", ASSET.CLOTHING, 4), // shirt
    shoes: item(red, "Heels (left foot)", ASSET.OBJECT),
    collar: item(collar, "Collar (neck)", ASSET.OBJECT),
    loose: item(root, "Hat (skull)", ASSET.OBJECT),
  };
  /** Wear an object as if the simulator attached it. */
  agent.attachObject = (it, point, fullId = uid()) => {
    const localId = 100 + region.objects.size;
    const state = ((point & 0x0f) << 4) | ((point & 0xf0) >> 4);
    region.objects.set(localId, { localId, fullId, parentId: 1, state, pcode: 9, nameValues: { AttachItemID: it.id } });
    region.byUuid.set(fullId, localId);
    return fullId;
  };
  agent.wearLayer = (it) => {
    const l = uid();
    inv.putItem({ id: l, parent: inv.cof, name: it.name, type: ASSET.LINK, assetId: it.id });
    inv.refreshWorn();
  };
  return { agent, inv, items, folders: { shared, outfits, red, collar }, region };
}

function setup() {
  const f = fakeAgent();
  const rlv = new Rlv(f.agent);
  f.agent.rlv = rlv;
  // the restricting objects exist in the region
  for (const id of [OBJ, OBJ2]) {
    const l = 50 + f.region.objects.size;
    f.region.objects.set(l, { localId: l, fullId: id, parentId: 0, pcode: 9, position: [128, 128, 20] });
    f.region.byUuid.set(id, l);
  }
  const say = (text, from = OBJ) => rlv.handleOwnerSay(from, "Cuffs", text);
  return { ...f, rlv, say };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

test("commands parse into behaviour, option and parameter", () => {
  assert.deepEqual(parseCommand("sendim:" + BOB + "=add"), { behav: "sendim", option: BOB, param: "add", rawParam: "add" });
  assert.deepEqual(parseCommand(" Fly=N "), { behav: "fly", option: "", param: "n", rawParam: "N" });
  assert.equal(parseCommand("clear").param, "");
  assert.equal(pointFromName("Collar (neck)"), 39);
  assert.equal(pointFromName("Hud thing (top right)"), 32);
  assert.equal(pointFromName("No point"), null);
});

test("restrictions, exceptions and secure restrictions", () => {
  const { rlv, say } = setup();
  say("@sendim=n,sendim:" + BOB + "=add");
  assert.equal(rlv.canSendIM(ALICE), false);
  assert.equal(rlv.canSendIM(BOB), true, "exception");
  say("@sendim_sec=n", OBJ2);
  assert.equal(rlv.canSendIM(BOB), false, "a secure restriction ignores other objects' exceptions");
  say("@sendim:" + BOB + "=add", OBJ2);
  assert.equal(rlv.canSendIM(BOB), true, "its own exception counts");
  say("@sendim_sec=y", OBJ2);
  say("@sendim=y");
  say("@clear", OBJ2);
  assert.equal(rlv.canSendIM(ALICE), true);
});

test("@permissive=n: only the restricting object's exceptions count", () => {
  const { rlv, say } = setup();
  say("@recvim=n,permissive=n");
  say("@recvim:" + BOB + "=add", OBJ2);
  assert.equal(rlv.canReceiveIM(BOB), false);
  say("@recvim:" + BOB + "=add");
  assert.equal(rlv.canReceiveIM(BOB), true);
});

test("outgoing chat: redirect, sendchat, channels, shout/whisper", () => {
  const { rlv, say } = setup();
  say("@redirchat:1234=add");
  assert.deepEqual(rlv.filterOutgoingChat("hello", 0, 1), [{ text: "hello", channel: 1234, type: 1 }]);
  say("@clear");
  say("@sendchat=n");
  assert.deepEqual(rlv.filterOutgoingChat("hello", 0, 1), []);
  assert.deepEqual(rlv.filterOutgoingChat('/me smiles and says "hi"', 0, 1), [], "no quoted speech in emotes");
  assert.equal(rlv.filterOutgoingChat("/me smiles warmly at everyone in the room right now", 0, 1)[0].text.length, 30);
  say("@emote=add");
  assert.equal(rlv.filterOutgoingChat("/me smiles warmly at everyone in the room right now", 0, 1)[0].text.length, 51);
  say("@clear");
  say("@sendchannel=n,sendchannel:7=add");
  assert.deepEqual(rlv.filterOutgoingChat("x", 5, 1), []);
  assert.equal(rlv.filterOutgoingChat("x", 7, 1).length, 1);
  say("@clear,chatshout=n,chatnormal=n");
  assert.equal(rlv.filterOutgoingChat("HEY", 0, 2)[0].type, 0, "shout → normal → whisper");
});

test("incoming chat: hidden speech, anonymous names, hidden location", () => {
  const { rlv, say } = setup();
  say("@recvchat=n,shownames=n,showloc=n");
  const msg = rlv.filterIncomingChat({ sourceType: 1, sourceId: BOB, from: "Bob Builder", text: "I'm in Sandbox, ask Bob Builder" });
  assert.equal(msg.text, "...");
  assert.equal(msg.from, anonymName(BOB));
  const obj = rlv.filterIncomingChat({ sourceType: 2, sourceId: OBJ, from: "Sign", text: "Welcome to Sandbox, Bob Builder" });
  assert.equal(obj.text, `Welcome to (Region hidden), ${anonymName(BOB)}`);
});

test("queries answer on their channel", async () => {
  const { rlv, say, agent } = setup();
  say("@version=2222,versionnum=3333,fly=n,tploc=n,getstatus=4444");
  await settle();
  assert.match(agent.said[0].text, /^RestrainedLove viewer v3\.4\.3 \(/);
  assert.deepEqual(agent.said[1], { text: RLV_VERSION_NUM, channel: 3333 });
  assert.deepEqual(agent.said[2], { text: "/fly/tploc", channel: 4444 });
  say("@getstatus:tp;|=5555");
  await settle();
  assert.equal(agent.said[3].text, "|tploc");
  say("@version=0");
  await settle();
  assert.equal(agent.said.length, 4, "never on public chat");
  void rlv;
});

test("@notify reports restriction changes", () => {
  const { say, agent } = setup();
  say("@notify:9999=add");
  say("@fly=n", OBJ2);
  say("@fly=y", OBJ2);
  assert.deepEqual(agent.said.map((s) => s.text), ["/fly=n", "/fly=y"]);
  say("@notify:8888;tp=add");
  say("@tploc=n", OBJ2);
  assert.ok(agent.said.some((s) => s.channel === 8888 && s.text === "/tploc=n"));
  assert.ok(!agent.said.some((s) => s.channel === 8888 && s.text.startsWith("/fly")));
});

test("the shared folder: getinv, getinvworn, findfolder, getpath", async () => {
  const { say, agent, items, folders } = setup();
  say("@getinv=1");
  await settle();
  assert.equal(agent.said[0].text, "Collar,Outfits");
  say("@getinv:outfits=2");
  await settle();
  assert.equal(agent.said[1].text, "Red dress", "hidden folders are left out");
  agent.attachObject(items.shoes, 7);
  say("@getinvworn:Outfits=3");
  await settle();
  assert.equal(agent.said[2].text, "|02,Red dress|20", "half of Red dress is worn");
  say("@findfolder:red&&dress=4");
  await settle();
  assert.equal(agent.said[3].text, "Outfits/Red dress");
  const collarObj = agent.attachObject(items.collar, 39);
  say("@getpath=5", collarObj);
  await settle();
  assert.equal(agent.said[4].text, "Collar");
  void folders;
});

test("force-wearing a folder attaches to the point in the item's name", async () => {
  const { say, agent, items, rlv } = setup();
  say("@attach:Collar=force");
  await new Promise((r) => setTimeout(r, 10));
  const rez = agent.sent.find((s) => s[0] === "RezSingleAttachmentFromInv");
  assert.ok(rez);
  assert.equal(rez[1].ObjectData.ItemID, items.collar.id);
  assert.equal(rez[1].ObjectData.AttachmentPt & 0x7f, 39);
  void rlv;
});

test("locks: @detach=n on itself, attachment points, clothing layers", () => {
  const { say, agent, items, rlv, inv } = setup();
  const collar = agent.attachObject(items.collar, 39);
  say("@detach=n", collar);
  assert.equal(rlv.canTakeOff(items.collar), false);
  assert.equal(rlv.canWear(items.loose, 39, false), false, "replacing it would take it off");
  assert.equal(rlv.canWear(items.loose, 39, true), true, "adding next to it is fine");
  say("@addattach:skull=n");
  assert.equal(rlv.canWear(items.loose, 2, true), false);
  say("@remoutfit:shirt=n");
  agent.wearLayer(items.dress);
  assert.equal(rlv.canTakeOff(items.dress), false);
  assert.equal(inv.isWorn(items.dress), true);
  say("@detachme=force", collar);
  assert.ok(agent.sent.some((s) => s[0] === "detach" && s[2]?.force), "@detachme works even when locked");
});

test("@unsharedwear: only things in #RLV can be put on", () => {
  const { say, items, rlv } = setup();
  say("@unsharedwear=n");
  assert.equal(rlv.canWear(items.loose, 0, true), false);
  assert.equal(rlv.canWear(items.collar, 0, true), true);
});

test("getoutfit and getattach", async () => {
  const { say, agent, items } = setup();
  agent.wearLayer(items.dress);
  agent.attachObject(items.collar, 39);
  say("@getoutfit=1,getoutfit:shirt=2,getattach:neck=3,getattach:chest=4");
  await settle();
  assert.equal(agent.said[0].text, "00010000000000000");
  assert.equal(agent.said[1].text, "1");
  assert.equal(agent.said[2].text, "1");
  assert.equal(agent.said[3].text, "0");
});

test("touch limits", () => {
  const { say, rlv } = setup();
  say("@fartouch=n");
  assert.equal(rlv.canTouch({ objectId: OBJ2, distance: 1 }), true);
  assert.equal(rlv.canTouch({ objectId: OBJ2, distance: 3 }), false);
  assert.equal(rlv.canTouch({ objectId: OBJ2, hud: true, attachment: true, self: true, distance: 0 }), true, "HUDs aren't far");
  say("@touchhud=n");
  assert.equal(rlv.canTouch({ objectId: OBJ2, hud: true, attachment: true, self: true }), false);
  say("@touchme=add", OBJ2);
  assert.equal(rlv.canTouch({ objectId: OBJ2, hud: true, attachment: true, self: true }), true, "@touchme lets that object be touched");
});

test("teleport, sit and movement restrictions", () => {
  const { say, rlv, agent } = setup();
  say("@tplm=n,tplure=n,tplure:" + BOB + "=add,accepttp:" + BOB + "=add,sittp=n,fly=n");
  assert.equal(rlv.canTeleport("landmark"), false);
  assert.equal(rlv.canTeleport("location"), true);
  assert.equal(rlv.canTeleport("lure", ALICE), false);
  assert.equal(rlv.canTeleport("lure", BOB), true);
  assert.equal(rlv.autoAcceptLure(BOB), true);
  assert.equal(rlv.canSit(1.0), true);
  assert.equal(rlv.canSit(5.0), false);
  assert.equal(rlv.canFly(), false);
  say("@unsit=n");
  agent.sitting = true;
  assert.equal(rlv.canTeleport("location"), false, "a teleport would stand you up");
  assert.equal(rlv.canTeleport("force"), true);
});

test("camera limits and vision spheres", () => {
  const { say, rlv } = setup();
  say("@camdistmax:5=n,camdistmax:3=n,camdistmin:1=n,camunlock=n,camdrawmin:2=n,camdrawmax:6=n,camdrawalphamax:0.9=n");
  const c = rlv.camera();
  assert.equal(c.maxDist, 3);
  assert.equal(c.minDist, 1);
  assert.equal(c.unlock, true);
  assert.deepEqual(c.vision, { min: 2, max: 6, alphaMin: 0, alphaMax: 0.9, color: [0, 0, 0] });
  say("@clear=cam");
  assert.equal(rlv.camera().maxDist, Infinity);
});

test("restrictions of objects that are gone are lifted", () => {
  const { say, rlv, region } = setup();
  say("@fly=n", OBJ2);
  region.objects.delete(region.byUuid.get(OBJ2));
  region.byUuid.delete(OBJ2);
  rlv.collectGarbage();
  assert.equal(rlv.canFly(), false, "one miss isn't enough (it may be crossing a border)");
  rlv.collectGarbage();
  assert.equal(rlv.canFly(), true);
  rlv.dispose();
});

test("the agent: owner-say commands are taken, not shown; typed chat goes where RLV says", async () => {
  const { Agent } = await import("../client/src/session/agent.js");
  const { stringToBytes } = await import("../client/src/net/codec.js");
  const a = new Agent();
  a.agentId = ME;
  a.sessionId = uid();
  const sent = [];
  a.region = { handle: 1n, objects: new Map(), byUuid: new Map(), getByUuid: () => null, circuit: { send: (name, blocks) => sent.push([name, blocks]) } };
  a.regions.set("1", a.region);
  a.rlv = new Rlv(a);
  const shown = [];
  a.on("chat", (m) => shown.push(m));
  const ownerSay = (text) => a.handleMessage(a.region, { name: "ChatFromSimulator", blocks: { ChatData: [{ FromName: stringToBytes("Cuffs"), SourceID: OBJ, OwnerID: ME, SourceType: 2, ChatType: 8, Audible: 1, Position: [0, 0, 0], Message: stringToBytes(text) }] } });
  ownerSay("@redirchat:42=add,fly=n");
  assert.equal(shown.length, 0, "commands are not chat");
  assert.equal(a.rlv.canFly(), false);
  ownerSay("just talking to you");
  assert.equal(shown.length, 1);
  a.say("hello");
  const chat = sent.filter((s) => s[0] === "ChatFromViewer");
  assert.equal(chat.length, 1);
  assert.equal(chat[0][1].ChatData.Channel, 42);
  a.rlv.dispose();
});
