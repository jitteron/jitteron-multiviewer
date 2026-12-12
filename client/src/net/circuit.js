// One LLUDP circuit to a simulator: sequence numbers, reliable delivery,
// acknowledgements, duplicate suppression, pings both ways, and when the
// simulator was last heard from (Agent.checkConnection decides it is gone).
import { FLAG_RESENT } from "./codec.js";

const RESEND_MS = 1200;
const MAX_RESENDS = 5;
const ACK_FLUSH_MS = 100;

export class Circuit {
  constructor({ transport, codec, ip, port, code, onMessage, onLog }) {
    this.transport = transport;
    this.codec = codec;
    this.ip = ip;
    this.port = port;
    this.code = code;
    this.onMessage = onMessage;
    this.onLog = onLog || (() => {});
    this.seq = 1;
    this.pendingAcks = [];
    this.unacked = new Map(); // seq -> { packet, sent, tries, name }
    this.seenReliable = new Map(); // seq -> time
    this.closed = false;
    this.lastReceived = performance.now();
    this.lastHeard = Date.now(); // wall clock: also counts time the computer slept
    this.lastPing = 0;
    this.pingId = 0;
    this.pingSent = new Map(); // ping id -> sent (ms)
    this.rtt = null; // round trip of the last answered ping, ms
    this.packetsIn = 0;
    this.packetsOut = 0;
    this.packetsLost = 0;
    transport.register(ip, port, (raw) => this.receive(raw));
    this.timer = setInterval(() => this.tick(), ACK_FLUSH_MS);
  }

  get key() {
    return `${this.ip}:${this.port}`;
  }

  send(name, blocks, reliable = false) {
    if (this.closed) return;
    const seq = this.seq++;
    // Piggyback up to 16 pending acks on outgoing packets
    const acks = this.pendingAcks.splice(0, 16);
    let packet;
    try {
      packet = this.codec.buildPacket(name, blocks, seq, { reliable, acks });
    } catch (e) {
      this.onLog(`encode ${name} failed: ${e.message}`);
      return;
    }
    if (reliable) this.unacked.set(seq, { packet, sent: performance.now(), tries: 0, name });
    this.transport.send(this.ip, this.port, packet);
    this.packetsOut++;
    return seq;
  }

  receive(raw) {
    if (this.closed) return;
    this.lastReceived = performance.now();
    this.lastHeard = Date.now();
    this.packetsIn++;
    let pkt;
    try {
      pkt = this.codec.decodePacket(raw);
    } catch (e) {
      this.onLog(`bad packet: ${e.message}`);
      return;
    }
    for (const a of pkt.acks) this.unacked.delete(a);
    if (pkt.reliable) {
      this.pendingAcks.push(pkt.seq);
      if (this.seenReliable.has(pkt.seq)) return; // duplicate resend
      this.seenReliable.set(pkt.seq, this.lastReceived);
    }
    if (!pkt.blocks) return; // unknown message
    switch (pkt.name) {
      case "PacketAck":
        for (const p of pkt.blocks.Packets) this.unacked.delete(p.ID);
        return;
      case "StartPingCheck":
        this.send("CompletePingCheck", { PingID: { PingID: pkt.blocks.PingID[0].PingID } });
        return;
      case "CompletePingCheck": {
        const sent = this.pingSent.get(pkt.blocks.PingID[0].PingID);
        if (sent != null) this.rtt = Math.round(performance.now() - sent);
        this.pingSent.clear();
        return;
      }
      default:
        try {
          this.onMessage(pkt, this);
        } catch (e) {
          console.error(`handler ${pkt.name}`, e);
        }
    }
  }

  tick() {
    const now = performance.now();
    if (this.pendingAcks.length) {
      while (this.pendingAcks.length) {
        const ids = this.pendingAcks.splice(0, 250).map((ID) => ({ ID }));
        const seq = this.seq++;
        const packet = this.codec.buildPacket("PacketAck", { Packets: ids }, seq);
        this.transport.send(this.ip, this.port, packet);
      }
    }
    for (const [seq, u] of this.unacked) {
      if (now - u.sent < RESEND_MS) continue;
      if (u.tries >= MAX_RESENDS) {
        this.unacked.delete(seq);
        this.packetsLost++;
        continue;
      }
      u.tries++;
      u.sent = now;
      u.packet[0] |= FLAG_RESENT;
      this.transport.send(this.ip, this.port, u.packet);
    }
    if (this.seenReliable.size > 2000) {
      for (const [s, t] of this.seenReliable) if (now - t > 60_000) this.seenReliable.delete(s);
    }
  }

  /** Ask the simulator for an answer (CompletePingCheck): proof it still hears us. */
  ping() {
    const id = (this.pingId = (this.pingId + 1) & 0xff);
    let oldest = 0;
    for (const seq of this.unacked.keys()) if (!oldest || seq < oldest) oldest = seq;
    this.lastPing = Date.now();
    if (this.pingSent.size > 16) this.pingSent.clear();
    this.pingSent.set(id, performance.now());
    this.send("StartPingCheck", { PingID: { PingID: id, OldestUnacked: oldest } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.transport.unregister(this.ip, this.port);
  }
}
