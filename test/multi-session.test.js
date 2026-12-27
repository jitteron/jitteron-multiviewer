// The multi viewer's per-account session: offers, dialogs, chat and accounts,
// against a fake agent (no network).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage ??= (() => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
})();

const { Session } = await import("../client/src/multi/session.js");
const { IM } = await import("../client/src/session/agent.js");
const { newAccount, hashPassword, sameName, loadAccounts, saveAccounts } = await import("../client/src/multi/accounts.js");

function fakeAgent() {
  const l = new Map();
  const calls = [];
  const rec = (name) => (...args) => calls.push([name, ...args]);
  return {
    calls,
    agentId: "aaaaaaaa-0000-0000-0000-000000000001",
    fullName: "Bot One",
    status: "online",
    position: [10, 20, 30],
    bodyYaw: 0,
    camera: null,
    on(ev, fn) {
      if (!l.has(ev)) l.set(ev, new Set());
      l.get(ev).add(fn);
      return () => l.get(ev).delete(fn);
    },
    emit(ev, ...a) {
      for (const fn of l.get(ev) || []) fn(...a);
    },
    nameOf: (id) => `name-${id.slice(0, 4)}`,
    // the grid's names (UUIDNameReply)
    gridNames: { "dddddddd-0000-0000-0000-000000000004": "Jane", "ffffffff-0000-0000-0000-000000000006": "Mallory Crook" },
    fetchName(id) {
      return Promise.resolve(this.gridNames[id] || null);
    },
    acceptLure: rec("acceptLure"),
    declineLure: rec("declineLure"),
    offerTeleport: rec("offerTeleport"),
    say: rec("say"),
    sendIM: rec("sendIM"),
    replyDialog: rec("replyDialog"),
    requestBalance: rec("requestBalance"),
    answerFriendship: rec("answerFriendship"),
    leaveSession: rec("leaveSession"),
    inventory: { answerOffer: (im, ok) => calls.push(["answerOffer", ok]) },
  };
}

function online(accountFields = {}, own = []) {
  const s = new Session(newAccount({ username: "bot.one", ...accountFields }), { settings: { botDrawDistance: 32 }, isOwnAccount: (id) => own.includes(id) });
  const a = fakeAgent();
  s.agent = a;
  s.wire(a);
  s.state = "online";
  return { s, a };
}

const lure = (fromId, fromName) => ({ dialog: IM.LURE_USER, fromId, fromName, sessionId: "lure-1", text: "" });

test("teleport offers: own accounts and listed names are accepted, others wait as a notice", async () => {
  const own = "bbbbbbbb-0000-0000-0000-000000000002";
  const { s, a } = online({ acceptTeleportsFrom: "Jane Resident, cccccccc-0000-0000-0000-000000000003" }, [own]);
  a.emit("lure", lure(own, "Bot Two"));
  a.emit("lure", lure("dddddddd-0000-0000-0000-000000000004", "jane.resident"));
  a.emit("lure", lure("cccccccc-0000-0000-0000-000000000003", "Someone"));
  await new Promise((r) => setTimeout(r, 0)); // the listed name is checked with the grid
  assert.equal(a.calls.filter((c) => c[0] === "acceptLure").length, 3);
  assert.equal(s.notices.length, 0);
  // someone else writing a listed name into the offer: the grid knows them by another name
  a.emit("lure", lure("ffffffff-0000-0000-0000-000000000006", "Jane Resident"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(a.calls.filter((c) => c[0] === "acceptLure").length, 3);
  assert.equal(s.notices.length, 1);
  s.answerNotice(s.notices[0].id, 1);
  assert.equal(s.notices.length, 0);
  a.emit("lure", lure("eeeeeeee-0000-0000-0000-000000000005", "Stranger"));
  assert.equal(a.calls.filter((c) => c[0] === "acceptLure").length, 3);
  assert.equal(s.notices.length, 1);
  s.answerNotice(s.notices[0].id, 1); // Decline
  assert.ok(a.calls.some((c) => c[0] === "declineLure"));
  assert.equal(s.notices.length, 0);
});

test("teleport offers from own accounts wait when that is turned off", () => {
  const own = "bbbbbbbb-0000-0000-0000-000000000002";
  const { s, a } = online({ trustOwnAccounts: false }, [own]);
  a.emit("lure", lure(own, "Bot Two"));
  assert.equal(a.calls.filter((c) => c[0] === "acceptLure").length, 0);
  assert.equal(s.notices.length, 1);
});

test("RLV decides teleport offers first, with or without graphics", () => {
  const own = "bbbbbbbb-0000-0000-0000-000000000002";
  const rlvFor = (rules) => ({ autoAcceptLure: () => false, autoAcceptTeleportRequest: () => false, canTeleport: () => true, hideNames: () => false, ...rules });
  // @accepttp: accepted (forced past other rules), even from a stranger
  let { s, a } = online();
  a.rlv = rlvFor({ autoAcceptLure: () => true });
  a.emit("lure", lure("eeeeeeee-0000-0000-0000-000000000005", "Stranger"));
  assert.deepEqual(a.calls.find((c) => c[0] === "acceptLure")[2], { force: true });
  assert.equal(s.notices.length, 0);
  // @tplure: declined, even from an own account that is otherwise trusted
  ({ s, a } = online({}, [own]));
  a.rlv = rlvFor({ canTeleport: () => false });
  a.emit("lure", lure(own, "Bot Two"));
  assert.ok(a.calls.some((c) => c[0] === "declineLure"));
  assert.ok(!a.calls.some((c) => c[0] === "acceptLure"));
  // @accepttprequest: a request is answered with an offer
  ({ s, a } = online());
  a.rlv = rlvFor({ autoAcceptTeleportRequest: () => true });
  a.emit("lure", { dialog: IM.REQUEST_TELEPORT, fromId: own, fromName: "Bot Two", sessionId: "r", text: "" });
  assert.equal(a.calls.find((c) => c[0] === "offerTeleport")[1], own);
  // blocked messages are shown once, not repeated
  a.emit("rlv-blocked", "You can't fly at the moment.");
  a.emit("rlv-blocked", "You can't fly at the moment.");
  assert.equal(s.tabs.get("local").lines.filter((l) => l.text.includes("fly")).length, 1);
});

test("script dialogs become notices whose buttons answer the script", () => {
  const { s, a } = online();
  a.emit("script-dialog", { objectId: "o", objectName: "Menu", owner: "X", message: "Pick", channel: -5, buttons: ["Yes", "No"] });
  const n = s.notices[0];
  assert.deepEqual(n.actions.map((x) => x.label), ["Yes", "No", "Ignore"]);
  s.answerNotice(n.id, 1);
  const reply = a.calls.find((c) => c[0] === "replyDialog");
  assert.equal(reply[2], 1);
  assert.equal(reply[3], "No");
  // llTextBox: the typed text is the answer
  a.emit("script-dialog", { objectId: "o", objectName: "Box", owner: "", message: "Name?", channel: 7, buttons: ["!!llTextBox!!"] });
  const box = s.notices[0];
  assert.ok(box.input);
  s.answerNotice(box.id, 0, "hello");
  assert.equal(a.calls.filter((c) => c[0] === "replyDialog").pop()[3], "hello");
});

test("other dialogs become notices too: places, object alerts and URLs sent as IMs", async () => {
  const { s, a } = online();
  a.teleportTo = (...args) => (a.calls.push(["teleportTo", ...args]), Promise.resolve());
  a.emit("script-teleport", { objectName: "Sign", regionName: "Ahern", position: [10.4, 20, 30], lookAt: [0, 0, 0] });
  assert.equal(s.notices[0].kind, "map");
  s.answerNotice(s.notices[0].id, 0);
  assert.deepEqual(a.calls.find((c) => c[0] === "teleportTo"), ["teleportTo", "Ahern", 10, 20, 30]);
  a.emit("im", { dialog: IM.FROM_TASK_AS_ALERT, fromId: "o", fromName: "Vendor", text: "Sold out" });
  assert.equal(s.notices[0].text, "Sold out");
  s.answerNotice(s.notices[0].id, 0);
  a.emit("im", { dialog: IM.GOTO_URL, fromId: "o", fromName: "Linden Lab", text: "Read this", bucket: new TextEncoder().encode("https://example.com/x\0") });
  assert.equal(s.notices[0].actions[0].url, "https://example.com/x");
  s.answerNotice(s.notices[0].id, 1);
  a.emit("im", { dialog: IM.GOTO_URL, fromId: "o", fromName: "X", text: "Run", bucket: new TextEncoder().encode("javascript:alert(1)\0") });
  assert.deepEqual(s.notices[0].actions.map((x) => x.label), ["OK"]);
});

test("inventory offers are kept automatically when the account says so", () => {
  const { s, a } = online({ acceptInventory: true });
  a.emit("inventory-offer", { dialog: IM.INVENTORY_OFFERED, fromName: "Jane", text: "Hat" });
  assert.deepEqual(a.calls.find((c) => c[0] === "answerOffer"), ["answerOffer", true]);
  assert.equal(s.notices.length, 0);
});

test("chat: channels in nearby chat, IM tabs, history per account", () => {
  const { s, a } = online();
  s.send("local", "/42 hello there");
  assert.deepEqual(a.calls.find((c) => c[0] === "say"), ["say", "hello there", 42, 1]);
  a.emit("im", { dialog: IM.MESSAGE, fromId: "ffffffff-0000-0000-0000-000000000006", fromName: "Jane", text: "hi", sessionId: "x" });
  const tab = s.tabs.get("im:ffffffff-0000-0000-0000-000000000006");
  assert.equal(tab.lines[0].text, "hi");
  s.send("im:ffffffff-0000-0000-0000-000000000006", "hey");
  assert.equal(a.calls.find((c) => c[0] === "sendIM")[1], "ffffffff-0000-0000-0000-000000000006");
  assert.equal(tab.lines.length, 2);
  a.emit("chat", { sourceType: 1, chatType: 1, from: "Jane", sourceId: "j", text: "/me waves" });
  const last = s.tabs.get("local").lines.at(-1);
  assert.ok(last.emote);
  assert.equal(last.text, " waves");
});

test("without graphics the agent's camera follows the avatar", () => {
  const { s, a } = online();
  a.bodyYaw = Math.PI / 2;
  a.emit("self-moved", a.position);
  assert.ok(Math.abs(a.camera.at[1] - 1) < 1e-9);
  assert.ok(Math.abs(a.camera.center[0] - 10) < 1e-9 && a.camera.center[1] < 20);
  // the 3D view moves it itself while it draws
  s.cameraLive = true;
  a.camera = null;
  a.emit("self-moved", a.position);
  assert.equal(a.camera, null);
});

test("a dropped connection is retried, a logout is not", () => {
  const { s, a } = online();
  s.wantOnline = true;
  a.emit("disconnected", "Connection to relay lost");
  assert.equal(s.state, "error");
  assert.ok(s.reconnectAt > Date.now());
  s.cancelReconnect();
  const b = online();
  b.s.wantOnline = false;
  b.a.emit("disconnected", "Logged out");
  assert.equal(b.s.state, "offline");
  assert.equal(b.s.reconnectAt, 0);
});

test("group chat stays out of the chat bar until opened; it counts on the Groups tab, not the account", () => {
  const { s, a } = online();
  const G = "99999999-0000-0000-0000-000000000001";
  const groupLine = (text) => a.emit("im", { dialog: IM.SESSION_SEND, fromId: "x", fromName: "Ann", sessionId: G, sessionName: "Builders", text });
  groupLine("hello all");
  groupLine("anyone here?");
  assert.deepEqual(s.barTabs().map(([id]) => id), ["local"], "not in the chat bar");
  assert.equal(s.groupUnread().get(G), 2);
  assert.equal(s.unread, 0, "the account card shows nothing for it");
  // an IM still opens its tab and counts
  a.emit("im", { dialog: IM.MESSAGE, fromId: "y", fromName: "Bob", sessionId: "y", text: "hi" });
  assert.equal(s.unread, 1);
  // opening it from the Groups tab puts it in the bar with what came before
  s.openGroupChat(G, "Builders");
  assert.ok(s.barTabs().some(([id]) => id === `s:${G}`));
  assert.equal(s.tabs.get(`s:${G}`).lines.length, 2);
  assert.equal(s.groupUnread().size, 0);
  // closing hides it without leaving: new lines show on the Groups tab again
  s.closeTab(`s:${G}`);
  assert.equal(a.calls.filter((c) => c[0] === "leaveSession").length, 0);
  assert.deepEqual(s.barTabs().map(([id]) => id), ["local", "im:y"]);
  groupLine("back again");
  assert.equal(s.groupUnread().get(G), 1);
});

test("the viewer never changes the active group by itself: only a choice sends ActivateGroup", async () => {
  const { Agent } = await import("../client/src/session/agent.js");
  const { stringToBytes } = await import("../client/src/net/codec.js");
  const G = "99999999-0000-0000-0000-000000000001", H = "99999999-0000-0000-0000-000000000002", NONE = "00000000-0000-0000-0000-000000000000";
  const a = new Agent();
  a.agentId = "aaaaaaaa-0000-0000-0000-000000000001";
  const sent = [];
  a.region = { circuit: { send: (name, blocks) => sent.push([name, blocks.AgentData?.GroupID]) } };
  // an account saved by an older version, with a group it used to put back
  const s = new Session(newAccount({ username: "bot.one", activeGroup: G }), { settings: {}, isOwnAccount: () => false, saveAccount: () => {} });
  s.wire(a);
  const report = (id) => a.handleMessage(a.region, { name: "AgentDataUpdate", blocks: { AgentData: [{ ActiveGroupID: id, GroupName: stringToBytes(""), GroupTitle: stringToBytes("") }] } });
  // whatever the grid reports (login, teleport, a change made in another viewer), it is shown, not undone
  report(NONE);
  report(H);
  report(NONE);
  assert.deepEqual(sent, []);
  assert.equal(a.activeGroup.id, NONE);
  // choosing one sends it, once
  a.activateGroup(G);
  assert.deepEqual(sent, [["ActivateGroup", G]]);
  report(G);
  report(H); // changed elsewhere afterwards: left as it is
  assert.equal(sent.length, 1);
  assert.equal(a.activeGroup.id, H);
  // leaving a group sends nothing either
  a.handleMessage(a.region, { name: "AgentDropGroup", blocks: { AgentData: [{ AgentID: a.agentId, GroupID: H }] } });
  assert.equal(a.activeGroup, null);
  assert.equal(sent.length, 1);
});

test("paying: the transfer the grid wants, an object's pay prices, and what the grid answers in nearby chat", async () => {
  const { Agent, PAY } = await import("../client/src/session/agent.js");
  const { stringToBytes } = await import("../client/src/net/codec.js");
  const { payees } = await import("../client/src/ui/pay-dialog.js");
  const ME = "aaaaaaaa-0000-0000-0000-000000000001", BOB = "bbbbbbbb-0000-0000-0000-000000000002", OBJ = "cccccccc-0000-0000-0000-000000000003";
  const a = new Agent();
  a.agentId = ME;
  const sent = [];
  a.region = { circuit: { send: (name, blocks) => sent.push([name, blocks]) } };
  const s = new Session(newAccount({ username: "bot.one" }), { settings: {}, isOwnAccount: () => false, saveAccount: () => {} });
  s.wire(a);
  a.pay(BOB, 25.7, { description: "thanks" });
  const m = sent[0][1].MoneyData;
  assert.equal(sent[0][0], "MoneyTransferRequest");
  assert.deepEqual([m.SourceID, m.DestID, m.Amount, m.TransactionType, m.Flags], [ME, BOB, 25, PAY.GIFT, 0]);
  assert.throws(() => a.pay(BOB, 0), /at least L\$1/);
  // an object: its buttons
  const price = a.requestPayPrice(null, OBJ);
  assert.deepEqual(sent.at(-1), ["RequestPayPrice", { ObjectData: { ObjectID: OBJ } }]);
  a.handleMessage(a.region, { name: "PayPriceReply", blocks: { ObjectData: [{ ObjectID: OBJ, DefaultPayPrice: 10 }], ButtonData: [{ PayButton: 5 }, { PayButton: -1 }, { PayButton: 20 }, { PayButton: 50 }] } });
  assert.deepEqual(await price, { defaultPrice: 10, buttons: [5, -1, 20, 50] });
  a.pay(OBJ, 20, { type: PAY.OBJECT, description: "Tip jar" });
  assert.equal(sent.at(-1)[1].MoneyData.TransactionType, PAY.OBJECT);
  // the answer: the balance, and the line in nearby chat
  const reply = (type, text, balance) => a.handleMessage(a.region, {
    name: "MoneyBalanceReply",
    blocks: {
      MoneyData: [{ AgentID: ME, TransactionID: ME, TransactionSuccess: true, MoneyBalance: balance, SquareMetersCredit: 0, SquareMetersCommitted: 0, Description: stringToBytes(text) }],
      TransactionInfo: [{ TransactionType: type, SourceID: ME, IsSourceGroup: false, DestID: BOB, IsDestGroup: false, Amount: 25, ItemDescription: stringToBytes("") }],
    },
  });
  reply(PAY.GIFT, "You paid Bob L$25.", 975);
  assert.equal(s.balance, 975);
  assert.equal(s.tabs.get("local").lines.at(-1).text, "You paid Bob L$25.");
  // a plain balance update says nothing
  const lines = s.tabs.get("local").lines.length;
  reply(0, "", 975);
  assert.equal(s.tabs.get("local").lines.length, lines);
  // whom it can pay: the other accounts first, then friends
  a.friends = new Map([[BOB, { id: BOB, online: true }]]);
  a.nameOf = (id) => (id === BOB ? "Bob" : id);
  a.regions = new Map();
  s.agent = a;
  const other = { agent: { agentId: "dddddddd-0000-0000-0000-000000000004" }, label: "Alt Two" };
  assert.deepEqual(payees(s, [s, other]).map((p) => [p.name, p.note]), [["Alt Two", "your account"], ["Bob", "friend, online"]]);
});

test("accounts: hashed passwords, names, storage", () => {
  const h = hashPassword("secret");
  assert.match(h, /^\$1\$[0-9a-f]{32}$/);
  assert.equal(hashPassword(h), h);
  assert.ok(sameName("jane.resident", "Jane Resident"));
  assert.ok(sameName("Jane", "jane resident"));
  assert.ok(!sameName("Jane Doe", "Jane"));
  saveAccounts([{ id: "1", username: "x" }]);
  const [acc] = loadAccounts();
  assert.equal(acc.username, "x");
  assert.equal(acc.autoReconnect, true);
});
