// VIEWER_LOGIN_URI locks the relay's login to one grid, whatever the browser asks for.
import { test } from "node:test";
import assert from "node:assert/strict";

// TEST-NET-3: a public-range address, so the relay's address guard lets it through
const LOCKED = "http://203.0.113.7:8002/";
process.env.VIEWER_LOGIN_URI = LOCKED;
process.env.VIEWER_GRID_NAME = "Test Grid";
const { loginToSimulator, LOCKED_GRID } = await import("../server/login.js");

async function loginGoesTo(opts) {
  const realFetch = globalThis.fetch;
  let url = null;
  globalThis.fetch = async (u) => {
    url = String(u);
    throw new Error("stop");
  };
  try {
    await assert.rejects(loginToSimulator({ username: "Test User", password: "pw", ...opts }), /stop/);
  } finally {
    globalThis.fetch = realFetch;
  }
  return url;
}

test("locked grid is reported with its name", () => {
  assert.deepEqual(LOCKED_GRID, { name: "Test Grid", loginUri: LOCKED });
});

test("a named grid is replaced by the locked one", async () => {
  assert.equal(await loginGoesTo({ grid: "agni" }), LOCKED);
});

test("a custom login URI is replaced by the locked one", async () => {
  assert.equal(await loginGoesTo({ loginUri: "https://login.example.org/" }), LOCKED);
});
