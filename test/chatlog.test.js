// Saving chats (chatlog/): how lines are written, which file they go to, what
// the settings let through, and searching the saved files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatLogger, formatLine, fileFor, stamp } from "../client/src/chatlog/logger.js";
import { safeName, searchFiles } from "../client/src/chatlog/store.js";

const D = new Date(2026, 11, 11, 9, 5);

test("lines are written as the desktop viewers write them", () => {
  assert.equal(stamp(D), "[2026/12/11 09:05]");
  assert.equal(formatLine({ who: "Jane Resident", text: "hello" }, D), "[2026/12/11 09:05]  Jane Resident: hello");
  assert.equal(formatLine({ who: "Jane Resident", text: " waves", emote: true }, D), "[2026/12/11 09:05]  Jane Resident waves");
  assert.equal(formatLine({ cls: "system", text: "Teleport failed" }, D), "[2026/12/11 09:05]  Teleport failed");
  assert.equal(formatLine({ who: "Bob", text: "two\nlines" }, D), "[2026/12/11 09:05]  Bob: two ⏎ lines");
});

test("each conversation has its own file", () => {
  assert.equal(fileFor("local", null, {}, D), "Nearby chat.txt");
  assert.equal(fileFor("im:x", { label: "Jane Resident" }, {}, D), "Jane Resident.txt");
  assert.equal(fileFor("s:g", { label: "Builders", group: true }, {}, D), "Builders (group).txt");
  assert.equal(fileFor("local", null, { daily: true }, D), "Nearby chat 2026-12-11.txt");
});

test("names become safe file and folder names", () => {
  assert.equal(safeName('A/B\\C:D*E?"F<G>H|I'), "A_B_C_D_E__F_G_H_I");
  assert.equal(safeName("..hidden.."), "hidden");
  assert.equal(safeName(""), "_");
  assert.equal(safeName("x".repeat(300)).length, 100);
});

function logger(config) {
  const settings = { chatLog: config };
  const writes = [];
  const log = new ChatLogger({ settings, saveSettings: () => {} });
  log.storePromise = Promise.resolve({ kind: "memory", ready: async () => true, append: async (account, file, text) => writes.push({ account, file, text }), describe: () => "memory" });
  return { log, writes };
}
const session = (tabs) => ({ account: { username: "Erl Test" }, label: "Erl Test", tabs: new Map(Object.entries(tabs)) });

test("nothing is saved until it is turned on", async () => {
  const { log, writes } = logger({ enabled: false });
  log.record(session({ local: { label: "Nearby" } }), "local", { who: "Jane", text: "hi" });
  await log.flush();
  assert.equal(writes.length, 0);
});

test("lines are gathered per file and follow the choices of what to save", async () => {
  const { log, writes } = logger({ enabled: true, nearby: true, ims: false, groups: true, system: false });
  const s = session({ local: { label: "Nearby" }, "im:j": { label: "Jane Resident" }, "s:g": { label: "Builders", group: true } });
  log.record(s, "local", { who: "Jane", text: "one" });
  log.record(s, "local", { who: "Bob", text: "two" });
  log.record(s, "local", { cls: "system", text: "a note of the viewer" });
  log.record(s, "im:j", { who: "Jane Resident", text: "private" });
  log.record(s, "s:g", { who: "Bob", text: "group line" });
  await log.flush();
  assert.deepEqual(writes.map((w) => [w.account, w.file, w.text.split("\n").length - 1]), [["Erl Test", "Nearby chat.txt", 2], ["Erl Test", "Builders (group).txt", 1]]);
  assert.match(writes[0].text, /\]  Jane: one\n.*\]  Bob: two\n$/);
});

test("search finds lines in every file, newest file first", async () => {
  const files = { "A/Nearby chat.txt": "[x]  Jane: Hello there\n[x]  Bob: bye\n", "B/Jane.txt": "[x]  Jane: hello again\n" };
  const store = { read: async (a, f) => files[`${a}/${f}`] };
  const list = [{ account: "A", file: "Nearby chat.txt", modified: 1 }, { account: "B", file: "Jane.txt", modified: 2 }];
  const hits = await searchFiles(store, list, "HELLO");
  assert.deepEqual(hits.map((h) => [h.account, h.line]), [["B", 0], ["A", 0]]);
  assert.equal((await searchFiles(store, list, "hello", 1)).length, 1);
  assert.deepEqual(await searchFiles(store, list, "  "), []);
});
