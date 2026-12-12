// SLURLs in picks and profiles: finding them in text and reading their place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSlurl, findSlurls, makeSlurl } from "../client/src/net/slurl.js";

test("the common SLURL forms", () => {
  assert.deepEqual(parseSlurl("http://maps.secondlife.com/secondlife/Da%20Boom/128/64/25"), { region: "Da Boom", x: 128, y: 64, z: 25 });
  assert.deepEqual(parseSlurl("https://maps.secondlife.com/secondlife/Ahern/10/20/30/"), { region: "Ahern", x: 10, y: 20, z: 30 });
  assert.deepEqual(parseSlurl("http://slurl.com/secondlife/Plum+Island/5/6/7"), { region: "Plum Island", x: 5, y: 6, z: 7 });
  assert.deepEqual(parseSlurl("secondlife://Mock Region/140/130/25"), { region: "Mock Region", x: 140, y: 130, z: 25 });
  assert.deepEqual(parseSlurl("secondlife:///app/teleport/Ahern/1.5/2/3"), { region: "Ahern", x: 1.5, y: 2, z: 3 });
});

test("left-out coordinates default to the region's centre", () => {
  assert.deepEqual(parseSlurl("http://maps.secondlife.com/secondlife/Ahern"), { region: "Ahern", x: 128, y: 128, z: 30 });
  assert.deepEqual(parseSlurl("http://maps.secondlife.com/secondlife/Ahern/50"), { region: "Ahern", x: 50, y: 128, z: 30 });
});

test("not an SLURL", () => {
  assert.equal(parseSlurl("https://example.com/secondlife/Ahern/1/2/3"), null);
  assert.equal(parseSlurl("Come to Ahern!"), null);
  assert.equal(parseSlurl(""), null);
});

test("SLURLs in a pick's description", () => {
  const text = "Our club: http://maps.secondlife.com/secondlife/Club%20Land/100/200/22 and the beach secondlife://Sunny/5/5/21. See you!";
  const found = findSlurls(text);
  assert.equal(found.length, 2);
  assert.equal(found[0].text, "http://maps.secondlife.com/secondlife/Club%20Land/100/200/22");
  assert.deepEqual(found[0].place, { region: "Club Land", x: 100, y: 200, z: 22 });
  assert.equal(text.slice(found[1].start, found[1].end), "secondlife://Sunny/5/5/21");
  assert.equal(found[1].place.region, "Sunny");
});

test("making an SLURL", () => {
  assert.equal(makeSlurl("Da Boom", 127.6, 64.2, 25), "http://maps.secondlife.com/secondlife/Da%20Boom/128/64/25");
  assert.deepEqual(parseSlurl(makeSlurl("Da Boom", 1, 2, 3)), { region: "Da Boom", x: 1, y: 2, z: 3 });
});
