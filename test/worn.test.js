// What an avatar wears (the profile's Wearing tab), the systems recognised from
// it, and the language guessed from a profile text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Region } from "../client/src/world/region.js";
import { detectGear, wornItems, watchWorn } from "../client/src/session/worn.js";
import { guessLanguage } from "../client/src/session/language.js";

const ADA = "cccccccc-0000-4000-8000-000000000003";
const state = (point) => ((point & 0xf) << 4) | (point >> 4);

function setup() {
  const region = new Region(0n);
  region.circuit = {};
  const listeners = new Map();
  const log = [];
  const agent = {
    regions: new Map([["0", region]]),
    builder: {
      properties: new Map(),
      select: (r, ids) => log.push(["select", ...ids]),
      deselect: (r, ids) => log.push(["deselect", ...ids]),
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
  };
  const emit = (ev, ...args) => [...(listeners.get(ev) || [])].forEach((fn) => fn(...args));
  const add = (o) => {
    region.upsert(o);
    emit("object-added", region, o);
  };
  const name = (id, n, description = "") => {
    const p = { id, name: n, description };
    agent.builder.properties.set(id, p);
    emit("object-properties-full", p, region);
  };
  return { agent, region, log, add, name, listeners };
}
const avatar = { localId: 21, fullId: ADA, pcode: 47, parentId: 0 };
const settle = () => new Promise((r) => setTimeout(r, 200));

test("worn items: attachments only, with their point and the floating text of every prim", () => {
  const { agent, add } = setup();
  assert.equal(wornItems(agent, ADA), null, "not in sight");
  add(avatar);
  add({ localId: 1, fullId: "a1", pcode: 9, parentId: 21, state: state(39), text: "" });
  add({ localId: 2, fullId: "a2", pcode: 9, parentId: 1, state: 0, text: "RLV relay on" });
  add({ localId: 3, fullId: "a3", pcode: 9, parentId: 0, state: 0 });
  const items = wornItems(agent, ADA);
  assert.equal(items.length, 1);
  assert.equal(items[0].pointName, "Neck");
  assert.equal(items[0].prims, 2);
  assert.equal(items[0].name, undefined);
  assert.deepEqual(detectGear(items).map((g) => g.label), ["RLV"]);
});

test("watching asks for each name once, lets go of the prims and follows changes", async () => {
  const { agent, region, log, add, name, listeners } = setup();
  add(avatar);
  add({ localId: 1, fullId: "a1", pcode: 9, parentId: 21, state: state(39) });
  add({ localId: 2, fullId: "a2", pcode: 9, parentId: 21, state: state(28) });
  let items;
  const stop = watchWorn(agent, ADA, (l) => (items = l), { keep: (r, id) => id === 2 });
  assert.deepEqual(log, [["select", 2, 1]]);
  name("a1", "OpenCollar 8.3");
  name("a2", "Mama Allpa tummy");
  await settle();
  assert.deepEqual(items.map((i) => i.name), ["Mama Allpa tummy", "OpenCollar 8.3"]);
  assert.deepEqual(log.slice(1), [["deselect", 1]], "a prim selected in the build window stays selected");
  add({ localId: 4, fullId: "a4", pcode: 9, parentId: 21, state: state(1) });
  await settle();
  assert.deepEqual(log.at(-1), ["select", 4]);
  for (const o of region.remove(1)) [...listeners.get("object-removed")].forEach((fn) => fn(region, o));
  await settle();
  assert.equal(items.length, 2);
  stop();
  assert.deepEqual(log.at(-1), ["deselect", 4]);
  assert.ok([...listeners.values()].every((s) => s.size === 0));
});

test("known systems are told by name, description or text, without false alarms", () => {
  const labels = (...names) => detectGear(names.map((n) => ({ name: n }))).map((g) => g.label);
  assert.deepEqual(labels("Mama Allpa Belly"), ["Mama Allpa"]);
  assert.deepEqual(labels("MamaAllpa v3"), ["Mama Allpa"]);
  assert.deepEqual(labels("Multi RLVa Relay"), ["RLV"]);
  assert.deepEqual(labels("Vista AO HUD"), ["AO"]);
  assert.deepEqual(labels("Curlvy hair", "Chaos boots", "Leather collar", "Success ring"), []);
  assert.deepEqual(detectGear([{ name: "Titler", text: "Bloodlines: 4 souls" }])[0].items, ["Titler"]);
});

test("the language of a profile text", () => {
  assert.equal(guessLanguage("I am here to build and to meet you, if you are nice. Have fun with my shop!"), "English");
  assert.equal(guessLanguage("Hei, jeg er fra Bergen og liker ikke regn. Hva med deg?"), "Norwegian");
  assert.equal(guessLanguage("Ich bin neu und spreche nicht viel Englisch, aber ich mag die Musik"), "German");
  assert.equal(guessLanguage("Привет, я люблю танцевать"), "Russian");
  assert.equal(guessLanguage("こんにちは、日本語だけです"), "Japanese");
  assert.equal(guessLanguage("♥ DJ ♥ 2009"), "");
  assert.equal(guessLanguage(""), "");
});
