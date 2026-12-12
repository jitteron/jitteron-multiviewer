import { test } from "node:test";
import assert from "node:assert/strict";

// netguard reads its settings at import
process.env.ALLOW_PRIVATE_NETWORKS = "false";
process.env.RELAY_ALLOW_HOSTS = "10.1.2.3, localhost";
const { addressAllowed, assertHostAllowed, initAllowHosts } = await import("../server/netguard.js");

test("private addresses are refused unless listed in RELAY_ALLOW_HOSTS", async () => {
  assert.equal(addressAllowed("10.1.2.3"), true, "listed IP");
  assert.equal(addressAllowed("10.1.2.4"), false, "unlisted private IP");
  assert.equal(addressAllowed("8.8.8.8"), true, "public IP");
  assert.equal(addressAllowed("127.0.0.1"), false, "a listed name counts only once resolved");
  await initAllowHosts(60_000);
  assert.equal(addressAllowed("127.0.0.1"), true, "localhost resolved");
  assert.equal(addressAllowed("192.168.1.1"), false, "the rest stays closed");
  await assertHostAllowed("localhost");
  await assert.rejects(assertHostAllowed("192.168.1.1"));
});
