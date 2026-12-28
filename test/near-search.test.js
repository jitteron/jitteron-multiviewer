// Nearby search: the text round a match, and which profile field it was found in.
import test from "node:test";
import assert from "node:assert/strict";
import { excerpt, firstMatch, profileFields } from "../client/src/session/near-search.js";

test("an excerpt shows the match with the words round it", () => {
  const text = "A long description\nof a red sofa that seats four people comfortably, sold in the shop next door";
  const e = excerpt(text, "SOFA", 12);
  assert.deepEqual(e, { before: "…on of a red ", match: "sofa", after: " that seats …" });
  assert.equal(excerpt(text, "piano"), null);
  assert.equal(excerpt("", "x"), null);
  assert.deepEqual(excerpt("short", ""), { before: "", match: "", after: "short" });
  assert.ok(excerpt(text, "", 10).after.endsWith("…"));
});

test("the first field that holds the query is the one shown", () => {
  const fields = profileFields("Ada Example", { properties: { about: "I build boats", flAbout: "Sailor", url: "" }, interests: { wantTo: ["Build"], languages: "Norsk" }, groups: [{ name: "Boat Builders", title: "Captain" }], picks: [{ name: "My harbour" }], notes: "met at the harbour" });
  assert.equal(firstMatch(fields, "ada").label, "Name");
  assert.equal(firstMatch(fields, "boat").label, "About");
  assert.equal(firstMatch(fields, "captain").label, "Group");
  assert.deepEqual(firstMatch(fields, "harbour"), { label: "Pick", before: "My ", match: "harbour", after: "" });
  assert.equal(firstMatch(fields, "norsk").label, "Languages");
  assert.equal(firstMatch(fields, "nothing like it"), null);
});
