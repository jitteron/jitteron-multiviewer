// Without VIEWER_LOGIN_URI the relay logs in only to the built-in grids and
// LOGIN_URIS: a login server of anyone's own would otherwise hand out relay tokens.
import { test } from "node:test";
import assert from "node:assert/strict";

delete process.env.VIEWER_LOGIN_URI;
delete process.env.ALLOW_ANY_GRID;
process.env.LOGIN_URIS = "http://203.0.113.7:8002/";
const { loginToSimulator, loginUriAllowed, deps } = await import("../server/login.js");

test("only known login servers are used", async () => {
  assert.equal(loginUriAllowed("https://login.agni.lindenlab.com/cgi-bin/login.cgi"), true);
  assert.equal(loginUriAllowed("http://203.0.113.7:8002"), true, "LOGIN_URIS, trailing slash or not");
  assert.equal(loginUriAllowed("https://login.example.org/"), false);
  const realFetch = deps.fetch;
  let called = 0;
  deps.fetch = async () => {
    called++;
    throw new Error("stop");
  };
  try {
    await assert.rejects(loginToSimulator({ username: "Test User", password: "pw", loginUri: "https://login.example.org/" }), /only logs in to/);
    assert.equal(called, 0, "never contacted");
    await assert.rejects(loginToSimulator({ username: "Test User", password: "pw", grid: "agni" }), /stop/);
    assert.equal(called, 1);
  } finally {
    deps.fetch = realFetch;
  }
});
