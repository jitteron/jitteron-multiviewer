// The AI chat (docs/ai-chat.md): AIChat's engine ported into the viewer — prompts,
// when to reply, the rolling buffer and memory, usage and cost, and the relay's /api/ai.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const { AiService, compactBatch, normalizeChatPatch } = await import("../client/src/ai/engine.js");
const { MemoryStore } = await import("../client/src/ai/store.js");
const { buildReplyMessages, buildSummaryMessages, cleanReply } = await import("../client/src/ai/prompts.js");
const { readUsage, usageReport, costOf } = await import("../client/src/ai/usage.js");
const { effortToSend } = await import("../client/src/ai/grok.js");
const { attachAiProxy, aiTarget } = await import("../server/ai-proxy.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ME = "11111111-1111-1111-1111-111111111111";
const BOB = "22222222-2222-2222-2222-222222222222";
const OTHER = "33333333-3333-3333-3333-333333333333";

class FakeAgent {
  constructor() {
    this.l = new Map();
    this.agentId = ME;
    this.fullName = "Ada Lovelace";
    this.region = { name: "Testland" };
    this.position = [128, 128, 25];
    this.said = [];
  }
  on(ev, fn) {
    (this.l.get(ev) || this.l.set(ev, new Set()).get(ev)).add(fn);
    return () => this.l.get(ev).delete(fn);
  }
  emit(ev, ...a) {
    for (const fn of this.l.get(ev) || []) fn(...a);
  }
  say(text) {
    this.said.push(text);
    // the simulator echoes our own chat back
    this.hear(ME, this.fullName, text);
  }
  hear(id, from, text, { pos = [130, 128, 25], sourceType = 1, chatType = 1 } = {}) {
    this.emit("chat", { from, sourceId: id, sourceType, chatType, position: pos, text, region: this.region });
  }
}

/** A fake xAI: answers with `reply(body, path)`; records every request. */
function fakeXai(reply = () => "Hello there") {
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname.replace(/^\/v1/, "");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, body, headers: init.headers });
    const text = await reply(body, path);
    if (text instanceof Error) return { ok: false, status: 500, statusText: "err", json: async () => ({ error: { message: text.message } }) };
    const usage = { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 5 }, cost_in_usd_ticks: 25_000_000 };
    if (path === "/responses") return { ok: true, status: 200, json: async () => ({ output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 10, output_tokens: 3 } }) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }], usage }) };
  };
  return { fetch, calls };
}

async function setup({ reply, chat = {}, ai = {} } = {}) {
  const xai = fakeXai(reply);
  const settings = { ai: { apiKey: "xai-test-key-123456", ...ai } };
  const service = new AiService({ settings, store: new MemoryStore(), fetch: xai.fetch, isOwnAccount: (id) => id === OTHER, debounceMs: 5 });
  const agent = new FakeAgent();
  const session = { id: "acc1", label: "Ada Lovelace", agent, online: true, account: { username: "ada.lovelace" } };
  const c = service.chatFor(session);
  await c.ready;
  c.attach(agent);
  c.update({ enabled: true, cooldownSeconds: 0, ...chat });
  return { service, agent, c, xai, settings };
}

test("prompts: cache-friendly order, AI lines as assistant turns, note on the newest turn", () => {
  const chat = { botName: "Ada", persona: "A poet.", memoryEnabled: true, memory: "- Bob likes tea" };
  const rows = [
    { kind: "chat", speakerName: "Bob", text: "hi Ada" },
    { kind: "ai", speakerName: "Ada", text: "Hello Bob" },
    { kind: "chat", speakerName: "Bob", text: "how are you" },
    { kind: "chat", speakerName: "Cy", text: "hey" },
  ];
  const m = buildReplyMessages(chat, rows, { smart: true, avatarName: "Ada Lovelace", globalContext: "Be kind." });
  assert.equal(m[0].role, "system");
  const sys = m[0].content;
  assert.ok(sys.indexOf("## Who you are") < sys.indexOf("## How to talk here"));
  assert.ok(sys.indexOf("## When to speak") < sys.indexOf("## Global context"));
  assert.ok(sys.indexOf("## Global context") < sys.indexOf("## What you remember"));
  assert.match(sys, /avatar Ada Lovelace/);
  assert.deepEqual(m.slice(1).map((x) => x.role), ["user", "assistant", "user"]);
  assert.match(m[3].content, /^\{\{ .* UTC · talking recently: Bob, Cy · your choice \}\}\nBob: how are you\nCy: hey$/);
  const s = buildSummaryMessages(chat, rows.map((r) => ({ ...r, createdAt: 0 })), { maxLines: 50 });
  assert.match(s[0].content, /at most 50 lines/);
  assert.match(s[1].content, /Ada \(AI\): Hello Bob/);
});

test("cleanReply: skip, own-name prefix, bracket-only lines, citations, length", () => {
  const chat = { botName: "Ada", maxReplyChars: 60 };
  assert.equal(cleanReply("[skip]", chat), "");
  assert.equal(cleanReply("(nods)", chat), "");
  assert.equal(cleanReply("Ada: hi there", chat), "hi there");
  assert.equal(cleanReply("{{ note }} **Sure** [1]", chat), "Sure");
  assert.equal(cleanReply("See [the news](https://x.test/a).", chat), "See the news.");
  const long = cleanReply("This first sentence is long enough here. Another sentence that goes on and on.", chat);
  assert.equal(long, "This first sentence is long enough here.");
  assert.equal(effortToSend("grok-4.6", "xhigh"), "xhigh");
  assert.equal(effortToSend("grok-4-fast-reasoning", "low"), "");
});

test("named: replies as the avatar, keeps the line once, records usage and cost", async () => {
  const { agent, c, xai, service } = await setup();
  agent.hear(BOB, "Bob Smith", "hey ada, how are you?");
  await sleep(60);
  assert.equal(xai.calls.length, 1);
  const call = xai.calls[0];
  assert.equal(call.path, "/chat/completions");
  assert.equal(call.body.model, "grok-4.6");
  assert.equal(call.body.reasoning_effort, "low");
  assert.equal(call.headers.Authorization, "Bearer xai-test-key-123456");
  assert.equal(call.headers["x-grok-conv-id"], "acc1");
  assert.match(call.body.messages.at(-1).content, /you were addressed \}\}\nBob Smith: hey ada/);
  assert.deepEqual(agent.said, ["Hello there"]);
  assert.deepEqual(c.messages.map((m) => m.kind), ["chat", "ai"]); // the echo is not stored again
  assert.equal(c.messages[0].distance, 2);
  const r = service.report({ hours: 1 });
  assert.equal(r.totals.calls, 1);
  assert.equal(r.totals.spoke, 1);
  assert.equal(r.totals.cached, 800);
  assert.equal(r.totals.cost, 0.0025);
});

test("modes: smart lets the model skip, mention waits for the name, follow-up window", async () => {
  const quiet = await setup({ reply: () => "[skip]" });
  quiet.agent.hear(BOB, "Bob", "nice weather");
  await sleep(60);
  assert.equal(quiet.xai.calls.length, 1);
  assert.match(quiet.xai.calls[0].body.messages.at(-1).content, /your choice/);
  assert.deepEqual(quiet.agent.said, []);
  assert.equal(quiet.service.report().totals.quiet, 1);

  const m = await setup({ chat: { respondMode: "mention", followUpSeconds: 90 } });
  m.agent.hear(BOB, "Bob", "nice weather");
  await sleep(40);
  assert.equal(m.xai.calls.length, 0);
  m.agent.hear(BOB, "Bob", "Ada, what do you think?");
  await sleep(60);
  assert.equal(m.xai.calls.length, 1);
  m.agent.hear(BOB, "Bob", "and tomorrow?"); // inside the follow-up window
  await sleep(60);
  assert.equal(m.xai.calls.length, 2);
  m.agent.hear(OTHER, "Cy", "unrelated");
  await sleep(40);
  assert.equal(m.xai.calls.length, 2);
});

test("stop words silence it until it is named again; owner-only and listen distance", async () => {
  const { agent, c, xai } = await setup({ chat: { respondMode: "always", stopWords: "bye ada" } });
  agent.hear(BOB, "Bob", "bye ada");
  await sleep(40);
  assert.equal(xai.calls.length, 0);
  assert.equal(c.chat.stopped, true);
  agent.hear(BOB, "Bob", "anyone here?");
  await sleep(40);
  assert.equal(xai.calls.length, 0);
  agent.hear(BOB, "Bob", "ada?");
  await sleep(60);
  assert.equal(xai.calls.length, 1);
  assert.equal(c.chat.stopped, false);

  const o = await setup({ chat: { respondMode: "always", respondTo: "owner" } });
  o.agent.hear(BOB, "Bob", "hello ada");
  await sleep(40);
  assert.equal(o.xai.calls.length, 0);
  o.agent.hear(OTHER, "My Alt", "hello ada");
  await sleep(60);
  assert.equal(o.xai.calls.length, 1);

  const far = await setup({ chat: { listenDistance: 10 } });
  far.agent.hear(BOB, "Bob", "ada over here", { pos: [128, 160, 25] });
  await sleep(40);
  assert.equal(far.xai.calls.length, 0);
  assert.equal(far.c.messages[0].distance, 32);
  assert.equal(far.c.inRange(far.c.messages[0]), false);
});

test("objects only with the filter; own lines typed in the viewer are kept as said-as-AI", async () => {
  const { agent, c } = await setup({ chat: { respondMode: "mention" } });
  agent.hear("44444444-4444-4444-4444-444444444444", "Vendor", "buy now", { sourceType: 2 });
  assert.equal(c.messages.length, 0);
  c.update({ includeObjects: true, objectIgnore: "vendor" });
  agent.hear("44444444-4444-4444-4444-444444444444", "Vendor", "buy now", { sourceType: 2 });
  agent.hear("55555555-5555-5555-5555-555555555555", "Greeter", "welcome", { sourceType: 2 });
  assert.deepEqual(c.messages.map((m) => m.speakerName), ["Greeter"]);
  agent.hear(ME, "Ada Lovelace", "typed by hand");
  assert.equal(c.messages.at(-1).kind, "web");
  assert.equal(c.messages.at(-1).speakerName, "Ada");
  c.say("from the AI window");
  assert.equal(c.messages.filter((m) => m.text === "from the AI window").length, 1);
});

test("buffer rolls out in batches into memory; a failed summary keeps the lines", async () => {
  let fail = false;
  const { agent, c, xai } = await setup({
    chat: { respondMode: "mention", bufferSize: 10, memoryMaxLines: 3 },
    reply: (body) => (fail ? new Error("down") : body.max_tokens >= 900 ? "- one\n- two\n- three\n- four" : "ok"),
  });
  assert.equal(compactBatch(c.chat), 5);
  for (let i = 1; i <= 14; i++) agent.hear(BOB, "Bob", `line ${i}`);
  await sleep(40);
  assert.equal(c.messages.length, 14); // overflow 4 < one batch of 5
  agent.hear(BOB, "Bob", "line 15");
  await sleep(60);
  assert.equal(xai.calls.length, 1);
  assert.match(xai.calls[0].body.messages[1].content, /line 1\n[^]*line 5$/);
  assert.equal(c.messages.length, 10);
  assert.equal(c.messages[0].text, "line 6");
  assert.equal(c.chat.memory, "- one\n- two\n- three"); // cut to the memory limit
  assert.equal(c.chat.memoryLines, 5);
  assert.equal(c.chat.memoryThroughId, 5);

  fail = true;
  for (let i = 16; i <= 20; i++) agent.hear(BOB, "Bob", `line ${i}`);
  await sleep(60);
  assert.equal(c.messages.length, 15);
  assert.match(c.lastError, /Memory summary failed/);
  // backing off: more lines are kept, up to twice the window
  for (let i = 21; i <= 24; i++) agent.hear(BOB, "Bob", `line ${i}`);
  await sleep(40);
  assert.equal(c.messages.length, 19);
  assert.equal(xai.calls.length, 2);
});

test("web search uses the Responses API; usage and prices; settings are clamped", async () => {
  const { agent, xai, service } = await setup({ chat: { webSearch: true, model: "grok-4.5" } });
  agent.hear(BOB, "Bob", "ada, what's the news?");
  await sleep(60);
  assert.equal(xai.calls[0].path, "/responses");
  assert.deepEqual(xai.calls[0].body.tools, [{ type: "web_search" }]);
  assert.equal(xai.calls[0].body.prompt_cache_key, "acc1");
  assert.equal(xai.calls[0].body.model, "grok-4.5");
  service.updateDefaults({ prices: { models: { "grok-4.5": { input: 2, output: 10 } }, searchPer1k: 25 } });
  const r = service.report({ hours: 1, chatId: "acc1" });
  assert.equal(r.totals.searches, 1);
  assert.ok(Math.abs(r.totals.cost - ((10 * 2 + 3 * 10) / 1e6 + 0.025)) < 1e-12);
  assert.deepEqual(r.unpriced, []);
  assert.equal(readUsage({ usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 2 } } }).cached, 2);
  assert.equal(costOf({ model: "x", input: 1 }, {}), null);
  assert.equal(usageReport([], {}).totals.calls, 0);
  const p = normalizeChatPatch({ bufferSize: 5, listenDistance: 500, respondMode: "nope", triggerWords: "A, b,a" });
  assert.deepEqual(p, { bufferSize: 10, listenDistance: 100, triggerWords: ["a", "b"] });
});

test("off by default, and switched off it neither hears nor answers", async () => {
  const { agent, c, xai } = await setup({ chat: { enabled: false } });
  const fresh = new AiService({ settings: {}, store: new MemoryStore(), fetch: xai.fetch });
  const other = fresh.chatFor({ id: "x", agent, online: true });
  await other.ready;
  assert.equal(other.chat.enabled, false);
  agent.hear(BOB, "Bob", "ada?");
  await sleep(40);
  assert.equal(c.messages.length, 0);
  assert.equal(xai.calls.length, 0);
});

test("state survives a restart (same store)", async () => {
  const store = new MemoryStore();
  const xai = fakeXai();
  const s1 = new AiService({ settings: { ai: { apiKey: "xai-k-1234567890" } }, store, fetch: xai.fetch, debounceMs: 5 });
  const agent = new FakeAgent();
  const c1 = s1.chatFor({ id: "a", agent, online: true, label: "Ada" });
  await c1.ready;
  c1.attach(agent);
  c1.update({ enabled: true, persona: "Poet", memory: "- remembered" });
  agent.hear(BOB, "Bob", "hello");
  c1.save(true);
  await sleep(20);
  const s2 = new AiService({ settings: {}, store, fetch: xai.fetch });
  const c2 = s2.chatFor({ id: "a", agent, online: true });
  await c2.ready;
  assert.equal(c2.chat.persona, "Poet");
  assert.equal(c2.chat.memory, "- remembered");
  assert.equal(c2.messages[0].text, "hello");
  assert.equal(c2.nextId, 2);
});

test("relay /api/ai: logged-in only, xAI endpoints and hosts only, forwards the key", async () => {
  const hosts = new Set(["api.x.ai"]);
  assert.equal(aiTarget(undefined, "/chat/completions", hosts).url, "https://api.x.ai/v1/chat/completions");
  assert.match(aiTarget("https://evil.test/v1", "/chat/completions", hosts).error, /not allowed/);
  assert.match(aiTarget("http://api.x.ai/v1", "/chat/completions", hosts).error, /https/);
  assert.match(aiTarget(undefined, "/files", hosts).error, /unknown/);

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { status: 200, headers: new Map([["content-type", "application/json"]]), text: async () => '{"ok":1}' };
  };
  const readBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  };
  const handle = attachAiProxy({ authorize: (req) => req.headers["x-relay-token"] === "good", readBody, hosts, fetchImpl });
  const server = http.createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, "http://x")))) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(`${base}/api/ai/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(r.status, 401);
    r = await fetch(`${base}/api/ai/chat/completions`, { method: "POST", headers: { "x-relay-token": "good", "x-ai-base": "https://evil.test/v1" }, body: "{}" });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "x-relay-token": "good", authorization: "Bearer xai-abc", "x-grok-conv-id": "acc1", "content-type": "application/json" },
      body: '{"model":"grok-4.6"}',
    });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: 1 });
    assert.equal(seen[0].url, "https://api.x.ai/v1/chat/completions");
    assert.equal(seen[0].init.headers.Authorization, "Bearer xai-abc");
    assert.equal(seen[0].init.headers["x-grok-conv-id"], "acc1");
    assert.equal(String(seen[0].init.body), '{"model":"grok-4.6"}');
    assert.equal(seen[0].init.headers["x-relay-token"], undefined);
    r = await fetch(`${base}/api/ai/models`, { method: "POST", headers: { "x-relay-token": "good" }, body: "{}" });
    assert.equal(r.status, 405);
    // speech (the MCP tool speech_create): the sound comes back as it is
    const mp3 = Uint8Array.from([0xff, 0xfb, 0x90, 0x00, 0x80, 0xfe]);
    seen.length = 0;
    const speechHandle = attachAiProxy({ authorize: () => true, readBody, hosts, fetchImpl: async (url, init) => (seen.push({ url, init }), new Response(mp3, { headers: { "content-type": "audio/mpeg" } })) });
    const speechServer = http.createServer(async (req, res) => void (await speechHandle(req, res, new URL(req.url, "http://x"))));
    await new Promise((r) => speechServer.listen(0, "127.0.0.1", r));
    try {
      r = await fetch(`http://127.0.0.1:${speechServer.address().port}/api/ai/tts`, { method: "POST", headers: { authorization: "Bearer xai-abc" }, body: '{"text":"Hi"}' });
      assert.equal(r.headers.get("content-type"), "audio/mpeg");
      assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [...mp3]);
      assert.deepEqual([seen[0].url, seen[0].init.method, seen[0].init.headers.Authorization, seen[0].init.headers.Accept], ["https://api.x.ai/v1/tts", "POST", "Bearer xai-abc", undefined]);
      r = await fetch(`http://127.0.0.1:${speechServer.address().port}/api/ai/tts/voices`, { method: "POST", body: "{}" });
      assert.equal(r.status, 405);
    } finally {
      speechServer.close();
    }
  } finally {
    server.close();
  }
});
