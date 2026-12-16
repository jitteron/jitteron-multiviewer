// The AI chat in IMs (client/src/ai/im.js): one conversation and memory per person, answered
// like the Bots' IM agent: bursts coalesced, typing shown, long replies split, bounces respected,
// never the viewer's own accounts, and you can take a conversation over yourself.
import { test } from "node:test";
import assert from "node:assert/strict";

const { AiService } = await import("../client/src/ai/engine.js");
const { MemoryStore } = await import("../client/src/ai/store.js");
const { deliveryFailureReason, splitReplyLines, typingMs } = await import("../client/src/ai/im.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ME = "11111111-1111-1111-1111-111111111111";
const BOB = "22222222-2222-2222-2222-222222222222";
const OWN = "33333333-3333-3333-3333-333333333333";
const CY = "44444444-4444-4444-4444-444444444444";

class FakeAgent {
  constructor() {
    this.l = new Map();
    this.agentId = ME;
    this.fullName = "Ada Lovelace";
    this.region = { name: "Testland" };
    this.friends = new Map([[CY, {}]]);
    this.ims = []; // [to, text]
    this.typingLog = []; // [to, on]
  }
  on(ev, fn) {
    (this.l.get(ev) || this.l.set(ev, new Set()).get(ev)).add(fn);
    return () => this.l.get(ev).delete(fn);
  }
  emit(ev, ...a) {
    for (const fn of this.l.get(ev) || []) fn(...a);
  }
  sendIM(to, text) {
    this.ims.push([to, text]);
  }
  typing(to, on) {
    this.typingLog.push([to, on]);
  }
  im(fromId, fromName, text, extra = {}) {
    this.emit("im", { fromId, fromName, text, dialog: 0, offline: false, ...extra });
  }
}

const isMemoryCall = (body) => /long-term memory an AI character in Second Life has of one person/.test(body?.messages?.[0]?.content || "");

function fakeXai(reply) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const text = await reply(body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }) };
  };
  return { fetch, calls };
}

async function setup({ reply = () => "hi there!", chat = {}, store = new MemoryStore() } = {}) {
  const xai = fakeXai(reply);
  const service = new AiService({ settings: { ai: { apiKey: "xai-test-key-123456" } }, store, fetch: xai.fetch, isOwnAccount: (id) => id === OWN, imTiming: { coalesceMs: 20, thinkMs: [0, 0], lineMs: [0, 0] } });
  const agent = new FakeAgent();
  const shown = [];
  const session = { id: "acc1", label: "Ada Lovelace", agent, online: true, account: { username: "ada.lovelace" }, noteAiIm: (to, name, text) => shown.push([to, name, text]) };
  const c = service.chatFor(session);
  await c.ready;
  c.attach(agent);
  c.update({ imEnabled: true, ...chat });
  return { service, agent, c, xai, shown, store };
}

const replies = (xai) => xai.calls.filter((b) => !isMemoryCall(b));

test("answers an IM as the avatar, with typing, and shows it in the IM tab", async () => {
  const { agent, xai, shown, c, service } = await setup();
  agent.im(BOB, "Bob Smith", "hey Ada, how are you?");
  await sleep(120);
  assert.equal(replies(xai).length, 1);
  const m = xai.calls[0].messages;
  assert.match(m[0].content, /private instant-message \(IM\) conversation/);
  assert.match(m[0].content, /You are talking with Bob Smith\./);
  assert.match(m.at(-1).content, /^\{\{ .* UTC · IM from Bob Smith \}\}\nhey Ada, how are you\?$/);
  assert.deepEqual(agent.ims, [[BOB, "hi there!"]]);
  assert.deepEqual(agent.typingLog, [[BOB, true], [BOB, false]]);
  assert.deepEqual(shown, [[BOB, "Bob Smith", "hi there!"]]);
  const [person] = c.im.list();
  assert.equal(person.name, "Bob Smith");
  assert.equal(person.count, 2);
  assert.equal(service.report().byKind[0].key, "im/spoke");
});

test("a burst gets one answer; a long reply goes out as several IMs", async () => {
  const { agent, xai } = await setup({ reply: () => "First line.\n\nSecond line." });
  agent.im(BOB, "Bob Smith", "hi");
  agent.im(BOB, "Bob Smith", "you there?");
  agent.im(BOB, "Bob Smith", "you there?"); // the same line again at once: a duplicate
  await sleep(150);
  assert.equal(replies(xai).length, 1);
  assert.match(xai.calls[0].messages.at(-1).content, /\nhi\nyou there\?$/);
  assert.deepEqual(agent.ims.map((x) => x[1]), ["First line.", "Second line."]);
  assert.deepEqual(splitReplyLines("a\n\na\nb"), ["a", "b"]);
});

test("not answered: own accounts, offline, group, system, objects; [skip] stays quiet", async () => {
  const { agent, xai } = await setup({ reply: () => "[skip]" });
  agent.im(OWN, "My Alt", "hello"); // another account in this viewer: two AIs would never stop
  agent.im(BOB, "Bob Smith", "stored while you were away", { offline: true });
  agent.im(BOB, "Bob Smith", "group line", { dialog: 17 });
  agent.im("00000000-0000-0000-0000-000000000000", "Second Life", "maintenance");
  agent.im(BOB, "Some Object", "from an object", { dialog: 19 });
  await sleep(80);
  assert.equal(xai.calls.length, 0);
  agent.im(BOB, "Bob Smith", "ok");
  await sleep(80);
  assert.equal(xai.calls.length, 1);
  assert.equal(agent.ims.length, 0, "[skip]: nothing sent");
});

test("who it answers: friends, or listed names", async () => {
  const { agent, xai, c } = await setup({ chat: { imRespondTo: "friends" } });
  agent.im(BOB, "Bob Smith", "hi");
  agent.im(CY, "Cy Friend", "hi");
  await sleep(100);
  assert.deepEqual(agent.ims.map((x) => x[0]), [CY]);
  c.update({ imRespondTo: "listed", imNames: "bob" });
  agent.im(BOB, "Bob Smith", "hello again"); // a first name alone is not his name
  await sleep(100);
  assert.deepEqual(agent.ims.map((x) => x[0]), [CY]);
  c.update({ imRespondTo: "listed", imNames: "bob.smith" });
  agent.im(BOB, "Bob Smith", "hello again");
  agent.im(CY, "Cy Friend", "and me");
  await sleep(100);
  assert.deepEqual(agent.ims.map((x) => x[0]), [CY, BOB]);
  assert.equal(replies(xai).length, 2);
});

test("a bounce stops it until they write again", async () => {
  const { agent, xai } = await setup();
  assert.equal(deliveryFailureReason("User not online - message will be stored and delivered later."), "offline");
  assert.equal(deliveryFailureReason("busy", 20), "busy");
  agent.im(BOB, "Bob Smith", "hi");
  agent.im(BOB, "Bob Smith", "User not online - message will be stored and delivered later.", { dialog: 1 });
  await sleep(100);
  assert.equal(xai.calls.length, 0, "the bounce dropped the reply on its way");
  agent.im(BOB, "Bob Smith", "back now");
  await sleep(100);
  assert.equal(xai.calls.length, 1);
});

test("you write yourself: the AI steps back, and later sees your line as its own", async () => {
  const { agent, xai, c } = await setup({ chat: { imHandoffMinutes: 1 } });
  agent.im(BOB, "Bob Smith", "hi Ada");
  await sleep(100);
  c.im.onOwnIm(BOB, "hey Bob, it's me typing");
  agent.im(BOB, "Bob Smith", "oh hi you");
  await sleep(100);
  assert.equal(replies(xai).length, 1, "handed over: no AI reply");
  c.im.humanUntil.clear(); // the hand-over time is up
  agent.im(BOB, "Bob Smith", "still there?");
  await sleep(100);
  const m = replies(xai)[1].messages;
  assert.deepEqual(m.slice(1).map((x) => x.role), ["user", "assistant", "user"]);
  assert.match(m[2].content, /hi there!\nhey Bob, it's me typing/);
});

test("memory per person: old messages fold into what it remembers about them; others stay apart", async () => {
  let n = 0;
  const { agent, xai, c, store, service } = await setup({
    chat: { imHistory: 10, imMaxPerHour: 100 },
    reply: (body) => (isMemoryCall(body) ? "- Bob likes tea\n- Bob is from Oslo" : `reply ${++n}`),
  });
  for (let i = 0; i < 8; i++) {
    agent.im(BOB, "Bob Smith", `message ${i}`);
    await sleep(60);
  }
  await sleep(100);
  const mem = xai.calls.filter(isMemoryCall);
  assert.equal(mem.length, 1, "one batch folded");
  assert.match(mem[0].messages[1].content, /The person: Bob Smith/);
  assert.match(mem[0].messages[1].content, /Bob Smith: message 0/);
  const saved = await store.get("im:acc1:" + BOB);
  assert.equal(saved.memory, "- Bob likes tea\n- Bob is from Oslo");
  assert.ok(saved.rows.length <= 12);
  // the next reply to Bob carries his memory; Cy's has none
  agent.im(BOB, "Bob Smith", "remember me?");
  agent.im(CY, "Cy Friend", "hi");
  await sleep(150);
  const sys = (name) => replies(xai).filter((b) => b.messages[0].content.includes(`talking with ${name}`)).at(-1).messages[0].content;
  assert.match(sys("Bob Smith"), /What you remember about Bob Smith[^]*Bob likes tea/);
  assert.doesNotMatch(sys("Cy Friend"), /Bob likes tea/);
  assert.deepEqual(c.im.list().map((p) => p.name).sort(), ["Bob Smith", "Cy Friend"]);
  // kept between runs
  await sleep(600); // the settings are saved half a second after a change
  const again = new AiService({ settings: { ai: { apiKey: "xai-test-key-123456" } }, store, fetch: xai.fetch, isOwnAccount: () => false });
  const c2 = again.chatFor({ id: "acc1", label: "Ada", online: false, account: {} });
  await c2.ready;
  assert.deepEqual(c2.im.list().map((p) => p.name).sort(), ["Bob Smith", "Cy Friend"]);
  assert.equal((await c2.im.thread(BOB)).memory, "- Bob likes tea\n- Bob is from Oslo");
  // forgetting the account forgets its IM conversations
  await service.forget("acc1");
  assert.equal(await store.get("im:acc1:" + BOB), undefined);
});

test("at most so many replies per person per hour", async () => {
  const { agent, xai, c } = await setup({ chat: { imMaxPerHour: 2 } });
  for (const t of ["one", "two", "three"]) {
    agent.im(BOB, "Bob Smith", t);
    await sleep(80);
  }
  assert.equal(replies(xai).length, 2);
  assert.match(c.lastError, /2 replies in the last hour/);
});

test("switched off for one person: it neither reads nor answers them, stays off after a restart, and stops a reply on its way", async () => {
  const store = new MemoryStore();
  let release;
  const gate = new Promise((r) => (release = r));
  const { agent, c, xai } = await setup({ store, reply: async () => (await gate, "on my way!") });
  assert.equal(c.im.stateFor(BOB).state, "on");
  // a reply on its way is dropped when switched off
  agent.im(BOB, "Bob Smith", "hello?");
  await sleep(60);
  assert.equal(c.im.stateFor(BOB).state, "writing");
  c.im.setOff(BOB, true, "Bob Smith");
  release();
  await sleep(60);
  assert.deepEqual(agent.ims, []);
  assert.equal(c.im.stateFor(BOB).state, "off");
  // off: not read, not answered; others still are
  agent.im(BOB, "Bob Smith", "anyone there?");
  agent.im(CY, "Cy Young", "hi!");
  await sleep(120);
  assert.deepEqual(agent.ims, [[CY, "on my way!"]]);
  const bob = c.im.list().find((p) => p.id === BOB);
  assert.equal(bob.off, true);
  assert.equal(bob.count, 1); // only "hello?", from before
  // kept with the settings: still off for a new service on the same storage
  await sleep(600);
  const again = await setup({ store });
  assert.equal(again.c.im.isOff(BOB), true);
  assert.equal(again.c.im.stateFor(BOB).state, "off");
  // on again: answers from the next IM
  again.c.im.setOff(BOB, false);
  again.agent.im(BOB, "Bob Smith", "back?");
  await sleep(120);
  assert.deepEqual(again.agent.ims, [[BOB, "hi there!"]]);
  // a person you switched off before they ever wrote is listed too
  again.c.im.setOff("55555555-5555-5555-5555-555555555555", true, "Dee Dee");
  assert.equal(again.c.im.list().find((p) => p.name === "Dee Dee")?.off, true);
});

test("turnOn switches IMs on for the account too; you take over, then hand back", async () => {
  const { agent, c } = await setup({ chat: { imEnabled: false } });
  assert.equal(c.im.stateFor(BOB).state, "account-off");
  c.im.turnOn(BOB, "Bob Smith");
  assert.equal(c.chat.imEnabled, true);
  assert.equal(c.im.stateFor(BOB).state, "on");
  c.im.onOwnIm(BOB, "I'll take this one");
  assert.equal(c.im.stateFor(BOB).state, "handed-over");
  c.im.resume(BOB);
  agent.im(BOB, "Bob Smith", "ok");
  await sleep(120);
  assert.deepEqual(agent.ims, [[BOB, "hi there!"]]);
});

test("new accounts don't share their people list or switches", async () => {
  const xai = fakeXai(() => "x");
  const service = new AiService({ settings: { ai: { apiKey: "xai-test-key-123456" } }, store: new MemoryStore(), fetch: xai.fetch });
  const a = service.chatFor({ id: "a", label: "A", online: true, account: {} });
  const b = service.chatFor({ id: "b", label: "B", online: true, account: {} });
  await a.ready, await b.ready;
  a.im.setOff(BOB, true, "Bob");
  assert.equal(b.im.isOff(BOB), false);
  assert.notEqual(a.chat.imIndex, b.chat.imIndex);
});

test("IM: typing takes as long as the line at the typing speed, within limits", () => {
  const mid = () => 0.5; // no variation beyond the middle (×1.025)
  // 40 wpm = 200 characters a minute = 300 ms a character
  assert.equal(typingMs("x".repeat(40), 40, mid), Math.round(40 * 300 * 1.025));
  assert.ok(typingMs("x".repeat(80), 40, mid) > typingMs("x".repeat(40), 40, mid), "a longer line takes longer");
  assert.ok(typingMs("x".repeat(40), 80, mid) < typingMs("x".repeat(40), 40, mid), "a faster typist takes less");
  assert.equal(typingMs("ok", 40, mid), 1200, "never less than a moment");
  assert.equal(typingMs("x".repeat(1000), 40, mid), 30000, "never more than 30 s a line");
  const ms = typingMs("x".repeat(400), 0, mid);
  assert.ok(ms >= 1800 && ms <= 4500, "0 wpm: the short random time, whatever the length");
});

