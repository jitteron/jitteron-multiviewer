// Hover height: what is sent to the grid, when, and what is kept for the account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../client/src/session/agent.js";
import { Session } from "../client/src/multi/session.js";
import { newAccount } from "../client/src/multi/accounts.js";
import { toXML } from "../client/src/net/llsd.js";

const ME = "aaaaaaaa-0000-0000-0000-000000000001";
const region = (n) => ({ n, caps: { AgentPreferences: `cap${n}` } });
const idle = () => new Promise((r) => setTimeout(r, 10));

function setup() {
  const a = new Agent();
  a.agentId = ME;
  const sent = [];
  a.caps = { llsd: async (url, body) => void sent.push([url, toXML(body).match(/<key>hover_height<\/key><real>([^<]+)/)?.[1]]) };
  const saved = [];
  const s = new Session(newAccount({ username: "bot.one" }), { settings: {}, isOwnAccount: () => false, saveAccount: (acc) => saved.push(acc.hoverHeight) });
  s.agent = a;
  s.state = "online";
  return { a, s, sent, saved };
}

test("never chosen here: nothing is sent, and the grid's own height is shown", async () => {
  const { a, sent } = setup();
  a.setAgentRegion(region(1));
  await idle();
  assert.deepEqual(sent, []);
  a.appearances.set(ME, { hover: 0.25 });
  assert.equal(a.currentHover, 0.25);
});

test("moving the slider only previews; choosing sends, saves, and every new region is told", async () => {
  const { a, s, sent, saved } = setup();
  a.setAgentRegion(region(1));
  a.setHoverHeight(0.5);
  await idle();
  assert.deepEqual([sent, saved], [[], []]);
  await s.saveHoverHeight("1");
  assert.deepEqual([sent, saved], [[["cap1", "1"]], [1]]);
  a.setAgentRegion(region(2));
  await idle();
  assert.deepEqual(sent.at(-1), ["cap2", "1"]);
  await s.saveHoverHeight(9);
  assert.deepEqual(sent.at(-1), ["cap2", "2"], "kept within the limit");
});

test("the last of several quick choices is the one that stays", async () => {
  const { a, s, sent } = setup();
  a.setAgentRegion(region(1));
  await Promise.all([s.saveHoverHeight(0.1), s.saveHoverHeight(0.2), s.saveHoverHeight(0.3)]);
  assert.equal(sent.at(-1)[1], "0.3");
});

test("a region without the capability: said in the chat", async () => {
  const { a, s } = setup();
  a.setAgentRegion({ caps: {} });
  assert.equal(a.canHover, false);
  await s.saveHoverHeight(0.1);
  assert.match(s.tabs.get("local").lines.at(-1).text, /doesn't support hover height/);
});
