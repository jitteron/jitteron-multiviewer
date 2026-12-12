import { test } from "node:test";
import assert from "node:assert/strict";
import { CapSocket } from "../client/src/net/caps.js";

// A WebSocket stand-in: `serve(msg, ws)` answers what the client sends.
function fakeSocket({ serve = () => {}, failOpen = false } = {}) {
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      setTimeout(() => {
        if (failOpen) {
          this.onerror?.();
          this.onclose?.();
          return;
        }
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data) {
      const m = JSON.parse(data);
      this.sent.push(m);
      serve(m, this);
    }
    reply(m) {
      this.onmessage?.({ data: JSON.stringify(m) });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  return { FakeWS, sockets };
}

test("caps socket: requests and replies are matched by id, bodies travel as base64", async () => {
  const { FakeWS } = fakeSocket({
    serve: (m, ws) => {
      const body = Buffer.from(m.body64, "base64").toString();
      setTimeout(() => ws.reply({ id: m.id, status: 200, headers: { "content-type": "text/plain" }, body64: Buffer.from(`${m.method} ${m.url} ${body}`).toString("base64") }));
    },
  });
  const s = new CapSocket("ws://x/ws/caps", FakeWS);
  const [a, b] = await Promise.all([
    s.request("https://sim/cap/a", { method: "POST", headers: {}, body: new TextEncoder().encode("<llsd/>") }),
    s.request("https://sim/cap/b", { method: "GET", headers: {} }),
  ]);
  assert.equal(new TextDecoder().decode(a.bytes), "POST https://sim/cap/a <llsd/>");
  assert.equal(new TextDecoder().decode(b.bytes), "GET https://sim/cap/b ");
  assert.equal(a.headers["content-type"], "text/plain");
});

test("caps socket: an aborted request is cancelled on the server", async () => {
  const { FakeWS, sockets } = fakeSocket(); // never answers
  const s = new CapSocket("ws://x", FakeWS);
  const ac = new AbortController();
  const p = s.request("https://sim/eq", { method: "POST", headers: {}, body: new Uint8Array(1), signal: ac.signal });
  await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  await assert.rejects(p, { name: "AbortError" });
  assert.deepEqual(sockets[0].sent.at(-1), { cancel: sockets[0].sent[0].id });
});

test("caps socket: if it can't connect the caller falls back to HTTP (null)", async () => {
  const { FakeWS } = fakeSocket({ failOpen: true });
  const s = new CapSocket("ws://x", FakeWS);
  assert.equal(await s.request("https://sim/cap", { method: "GET", headers: {} }), null);
  // and does not retry the socket for a while
  assert.equal(await s.request("https://sim/cap", { method: "GET", headers: {} }), null);
  assert.equal(await new CapSocket("ws://x", null).request("https://sim/cap", { method: "GET", headers: {} }), null, "no WebSocket at all");
  assert.equal(await new CapSocket("ws://x", FakeWS).request("https://sim/up", { method: "POST", headers: {}, body: new Uint8Array(2 * 1024 * 1024) }), null, "large uploads use HTTP");
});

test("caps socket: requests in flight fail when the socket closes", async () => {
  const { FakeWS, sockets } = fakeSocket();
  const s = new CapSocket("ws://x", FakeWS);
  const p = s.request("https://sim/eq", { method: "POST", headers: {}, body: new Uint8Array(1) });
  await new Promise((r) => setTimeout(r, 5));
  sockets[0].close();
  await assert.rejects(p, /caps socket closed/);
});
