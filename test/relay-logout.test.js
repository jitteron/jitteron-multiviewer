import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import dgram from "node:dgram";
import { WebSocket } from "ws";

process.env.ALLOW_PRIVATE_NETWORKS = "true";
const { attachUdpRelay, logoutPacket, isLogoutRequest } = await import("../server/relay.js");

const AGENT = Buffer.from("d0fbdf36f1ca4934a0efbfae167cd031", "hex");
const SESSION = Buffer.from("11112222333344445555666677778888", "hex");

function useCircuitCode() {
  const p = Buffer.alloc(6 + 4 + 4 + 32);
  p[0] = 0x40; p.writeUInt32BE(1, 1); p[5] = 0;
  p.writeUInt32BE(0xffff0003, 6);
  p.writeUInt32BE(12345, 10);
  SESSION.copy(p, 14); AGENT.copy(p, 30);
  return p;
}
const frame = (port, pkt) => { const f = Buffer.alloc(6 + pkt.length); f.set([127, 0, 0, 1]); f.writeUInt16BE(port, 4); pkt.copy(f, 6); return f; };

async function rig() {
  const server = http.createServer();
  attachUdpRelay(server, { authorize: () => true, log() {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const sim = dgram.createSocket("udp4");
  await new Promise((r) => sim.bind(0, "127.0.0.1", r));
  const got = [];
  sim.on("message", (m) => got.push(m));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/udp?token=x`);
  await new Promise((r) => ws.on("open", r));
  const send = (pkt) => ws.send(frame(sim.address().port, pkt));
  const done = () => { sim.close(); server.close(); };
  return { ws, send, got, done };
}
const until = async (fn, ms = 2000) => { const t = Date.now(); while (!fn() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10)); };

test("relay: a viewer that leaves without logging out is logged out by the relay", async () => {
  const { ws, send, got, done } = await rig();
  send(useCircuitCode());
  await until(() => got.length === 1);
  ws.close(); // the page reloaded
  await until(() => got.some(isLogoutRequest));
  const out = got.find(isLogoutRequest);
  assert.ok(out, "LogoutRequest reached the simulator");
  assert.deepEqual(out.subarray(10, 26), AGENT);
  assert.deepEqual(out.subarray(26, 42), SESSION);
  done();
});

test("relay: no second logout after the viewer logged out itself", async () => {
  const { ws, send, got, done } = await rig();
  send(useCircuitCode());
  send(logoutPacket({ agentId: AGENT, sessionId: SESSION }, 9));
  await until(() => got.length === 2);
  ws.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(got.filter(isLogoutRequest).length, 1);
  done();
});
