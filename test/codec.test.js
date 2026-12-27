import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseTemplate } from "../client/src/net/template.js";
import { MessageCodec, zeroEncode, zeroDecode } from "../client/src/net/codec.js";

const tpl = parseTemplate(fs.readFileSync(new URL("../server/data/message_template.msg", import.meta.url), "utf8"));
const codec = new MessageCodec(tpl);

test("template has core messages", () => {
  for (const n of ["UseCircuitCode", "AgentUpdate", "ObjectUpdate", "LayerData", "PacketAck", "ChatFromSimulator"]) assert.ok(tpl.byName.get(n), n);
  assert.equal(tpl.byName.get("PacketAck").id, 0xfffffffb);
  assert.equal(tpl.byName.get("AgentUpdate").id, 4);
});

test("zerocode roundtrip", () => {
  const src = Uint8Array.from([1, 2, 3, 4, 5, 6, 0, 0, 0, 7, 0, 8, ...new Array(300).fill(0), 9]);
  const enc = zeroEncode(src, 6);
  const dec = zeroDecode(enc, 6);
  assert.deepEqual(Array.from(dec), Array.from(src.subarray(6)));
});

test("encode/decode roundtrip with acks", () => {
  const blocks = {
    AgentData: { AgentID: "11111111-2222-3333-4444-555555555555", SessionID: "00000000-0000-0000-0000-000000000001" },
    ChatData: { Message: "hello world", Type: 1, Channel: 0 },
  };
  const pkt = codec.buildPacket("ChatFromViewer", blocks, 42, { reliable: true, acks: [7, 8] });
  const d = codec.decodePacket(pkt);
  assert.equal(d.name, "ChatFromViewer");
  assert.equal(d.seq, 42);
  assert.ok(d.reliable);
  assert.deepEqual(d.acks, [7, 8]);
  assert.equal(d.blocks.AgentData[0].AgentID, blocks.AgentData.AgentID);
  assert.equal(new TextDecoder().decode(d.blocks.ChatData[0].Message).replace(/\0$/, ""), "hello world");
});

test("teleport offers go to the simulator as StartLure (not a lure IM)", async () => {
  const { Agent } = await import("../client/src/session/agent.js");
  const sent = [];
  const me = { agentId: "11111111-2222-3333-4444-555555555555", sessionId: "00000000-0000-0000-0000-000000000001", region: { circuit: { send: (name, blocks, reliable) => sent.push({ name, blocks, reliable }) } } };
  const to = "aaaaaaaa-2222-3333-4444-555555555555";
  Agent.prototype.offerTeleport.call(me, to, "x".repeat(400));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, "StartLure");
  assert.ok(sent[0].reliable);
  const d = codec.decodePacket(codec.buildPacket("StartLure", sent[0].blocks, 1, { reliable: true }));
  assert.equal(d.blocks.TargetData[0].TargetID, to);
  assert.equal(d.blocks.Info[0].LureType, 0);
  assert.equal(d.blocks.Info[0].Message.length, 255, "cut to fit, with its terminating zero");
  assert.equal(d.blocks.Info[0].Message[254], 0);
});

test("a script's question is decoded and answered with ScriptAnswerYes on the region it came from", async () => {
  const { Agent } = await import("../client/src/session/agent.js");
  const id = "11111111-2222-3333-4444-555555555555";
  const asked = codec.decodePacket(codec.buildPacket("ScriptQuestion", { Data: { TaskID: id, ItemID: id, ObjectName: "Ball", ObjectOwner: "Jane Doe", Questions: 0x10 }, Experience: { ExperienceID: id } }, 1));
  const sent = [];
  const events = [];
  const region = { handle: 5n, circuit: { send: (name, blocks, reliable) => sent.push({ name, blocks, reliable }) } };
  const me = { agentId: id, sessionId: "00000000-0000-0000-0000-000000000001", region: { circuit: { send: () => assert.fail("sent to the wrong region") } }, regions: new Map([["5", region]]), emit: (...e) => events.push(e), askedFrom: Agent.prototype.askedFrom };
  Agent.prototype.handleMessage.call(me, region, asked);
  const [ev, q] = events[0];
  assert.equal(ev, "script-question");
  assert.equal(q.objectName, "Ball");
  assert.equal(q.experienceId, id);
  Agent.prototype.answerScriptQuestion.call(me, q, q.questions);
  assert.equal(sent[0].name, "ScriptAnswerYes");
  const d = codec.decodePacket(codec.buildPacket("ScriptAnswerYes", sent[0].blocks, 2, { reliable: true }));
  assert.equal(d.blocks.Data[0].TaskID, id);
  assert.equal(d.blocks.Data[0].Questions, 0x10);
});

test("variable blocks and quaternions", () => {
  const pkt = codec.buildPacket("AgentUpdate", { AgentData: { BodyRotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], CameraCenter: [1, 2, 3], ControlFlags: 0x2001 } }, 1);
  const d = codec.decodePacket(pkt);
  const q = d.blocks.AgentData[0].BodyRotation;
  assert.ok(Math.abs(q[2] - Math.SQRT1_2) < 1e-6 && Math.abs(q[3] - Math.SQRT1_2) < 1e-6);
  assert.equal(d.blocks.AgentData[0].ControlFlags, 0x2001);
  const ack = codec.decodePacket(codec.buildPacket("PacketAck", { Packets: [{ ID: 5 }, { ID: 6 }] }, 2));
  assert.deepEqual(ack.blocks.Packets.map((p) => p.ID), [5, 6]);
});
