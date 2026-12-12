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

test("IPv6 spellings of private IPv4 addresses are refused", async () => {
  const { isPrivateAddress, assertUrlAllowed } = await import("../server/netguard.js");
  for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2002:a9fe:a9fe::1", "fec0::1", "ff02::1", "2001::1", "fe80::1%eth0", "::", "::1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::", "8.8.8.8"]) assert.equal(isPrivateAddress(ip), false, ip);
  for (const u of ["http://[::ffff:127.0.0.1]/", "http://[::ffff:169.254.169.254]/latest/meta-data/", "http://[::127.0.0.1]/", "http://[64:ff9b::a9fe:a9fe]/"]) {
    await assert.rejects(assertUrlAllowed(u), /not allowed/, u);
  }
});

test("safeFetch checks every redirect hop, not just the first URL", async () => {
  const http = await import("node:http");
  const { safeFetch } = await import("../server/netguard.js");
  // 127.0.0.1 is allowed here (RELAY_ALLOW_HOSTS: localhost); 127.0.0.2 is not
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") return res.end("fine");
    if (req.url === "/hop") return res.writeHead(302, { Location: "/ok" }).end();
    if (req.url === "/v6") return res.writeHead(302, { Location: `http://[::ffff:127.0.0.2]:${port}/ok` }).end();
    res.writeHead(302, { Location: `http://127.0.0.2:${port}/ok` }).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    assert.equal(await (await safeFetch(`http://127.0.0.1:${port}/hop`)).text(), "fine");
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/away`), /not allowed/);
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/v6`), /not allowed/);
    const manual = await safeFetch(`http://127.0.0.1:${port}/away`, { redirect: "manual" });
    assert.equal(manual.status, 302, "manual: the redirect itself comes back");
  } finally {
    server.close();
  }
});
