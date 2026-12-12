// UDP <-> WebSocket relay. Browsers cannot send UDP, so every WebSocket gets
// its own UDP socket on the server. Frames in both directions are:
//   [4 bytes IPv4][2 bytes port, big endian][raw LLUDP packet]
//
// A browser cannot be trusted to log out: on reload or tab close the page is
// gone before its LogoutRequest is sent, and the grid keeps the avatar in
// world, which then blocks the next login. So the relay watches the circuit:
// when the WebSocket closes and the viewer never sent LogoutRequest, the relay
// sends one itself to each simulator the viewer had a circuit with.
import dgram from "node:dgram";
import { WebSocketServer } from "ws";
import { addressAllowed, toWireAddress, fromWireAddress } from "./netguard.js";

const MAX_PACKET = 4096;
const LOGOUT_LINGER_MS = 1500; // keep the UDP socket open this long for the sims' replies
// What a viewer sends is small (agent updates, acks, chat): these limits never
// get in its way, but keep a relay token from turning this server into a UDP
// flooder or a reflector against well-known services (DNS, NTP, … on ports
// below 1024; simulators listen on high ports).
const MIN_PORT = 1024;
const MAX_PACKETS_PER_SEC = 500;
const MAX_BURST = 1000;

const live = new Set(); // relays still open, so a shutting-down server can log them out

/** Message number of an LLUDP packet as [frequency, number], or null; reads past zero-coding only for Low/Fixed ids we need. */
export function messageId(pkt) {
  if (pkt.length < 7) return null;
  const body = 6 + pkt[5]; // header (flags, seq, extra length) + extra bytes
  if (pkt[0] & 0x80) return null; // zero-coded: UseCircuitCode and LogoutRequest never are
  if (pkt.length < body + 1) return null;
  if (pkt[body] !== 0xff) return ["High", pkt[body]];
  if (pkt.length < body + 2) return null;
  if (pkt[body + 1] !== 0xff) return ["Medium", pkt[body + 1]];
  if (pkt.length < body + 4) return null;
  return ["Low", pkt.readUInt16BE(body + 2)];
}

/** {sessionId, agentId} bytes from a UseCircuitCode packet, or null. */
export function useCircuitCodeIds(pkt) {
  const id = messageId(pkt);
  if (!id || id[0] !== "Low" || id[1] !== 3) return null;
  const at = 6 + pkt[5] + 4 + 4; // message id, then Code U32
  if (pkt.length < at + 32) return null;
  return { sessionId: Buffer.from(pkt.subarray(at, at + 16)), agentId: Buffer.from(pkt.subarray(at + 16, at + 32)) };
}

export function isLogoutRequest(pkt) {
  const id = messageId(pkt);
  return !!id && id[0] === "Low" && id[1] === 252;
}

/** A LogoutRequest packet (Low 252: AgentID, SessionID), unreliable so nothing waits for an ack. */
export function logoutPacket(ids, seq) {
  const p = Buffer.alloc(6 + 4 + 32);
  p[0] = 0; // flags
  p.writeUInt32BE(seq >>> 0, 1);
  p[5] = 0; // no extra header
  p.writeUInt32BE(0xffff00fc, 6);
  ids.agentId.copy(p, 10);
  ids.sessionId.copy(p, 26);
  return p;
}

export function attachUdpRelay(server, { path = "/ws/udp", authorize, log = console.log }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PACKET + 16 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== path) return;
    if (authorize && !authorize(url.searchParams.get("token"))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    const udp = dgram.createSocket("udp4");
    const circuits = new Map(); // "ip:port" -> {ip, port, ids}
    let loggedOut = false;
    let closed = false;
    const relay = {
      close() {
        if (closed) return;
        closed = true;
        live.delete(relay);
        try { ws.close(); } catch {}
        if (!loggedOut && circuits.size) {
          // the viewer left without logging out: do it for them
          let seq = 0x7ffffff0;
          for (const c of circuits.values()) {
            const pkt = logoutPacket(c.ids, seq++);
            try { udp.send(pkt, c.port, toWireAddress(c.ip)); udp.send(pkt, c.port, toWireAddress(c.ip)); } catch {}
          }
          log(`[relay] viewer left without logging out: sent LogoutRequest to ${circuits.size} simulator(s)`);
          setTimeout(() => { try { udp.close(); } catch {} }, LOGOUT_LINGER_MS).unref();
        } else {
          try { udp.close(); } catch {}
        }
      },
    };
    live.add(relay);
    udp.on("error", () => relay.close());
    udp.on("message", (msg, rinfo) => {
      if (ws.readyState !== ws.OPEN) return;
      const out = Buffer.allocUnsafe(6 + msg.length);
      const parts = fromWireAddress(rinfo.address).split(".").map(Number);
      out[0] = parts[0]; out[1] = parts[1]; out[2] = parts[2]; out[3] = parts[3];
      out.writeUInt16BE(rinfo.port, 4);
      msg.copy(out, 6);
      ws.send(out, { binary: true });
    });
    udp.bind(0);

    const refused = new Set(); // addresses already reported, so each is logged once
    let tokens = MAX_BURST;
    let refilled = Date.now();
    ws.on("message", (data, isBinary) => {
      if (!isBinary || closed) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 7 || buf.length > MAX_PACKET + 6) return;
      const ip = `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
      const port = buf.readUInt16BE(4);
      if (port < MIN_PORT) return;
      const now = Date.now();
      tokens = Math.min(MAX_BURST, tokens + ((now - refilled) / 1000) * MAX_PACKETS_PER_SEC);
      refilled = now;
      if (tokens < 1) return;
      tokens -= 1;
      if (!addressAllowed(ip)) {
        if (!refused.has(ip)) {
          refused.add(ip);
          log(`[relay] dropping packets to ${ip}:${port}: private address not in RELAY_ALLOW_HOSTS`);
        }
        return;
      }
      const pkt = buf.subarray(6);
      const ids = useCircuitCodeIds(pkt);
      if (ids) circuits.set(`${ip}:${port}`, { ip, port, ids });
      else if (isLogoutRequest(pkt)) loggedOut = true;
      udp.send(pkt, port, toWireAddress(ip));
    });
    ws.on("close", () => relay.close());
    ws.on("error", () => relay.close());
  });

  return wss;
}

/** Close every relay (logging out viewers that are still in world). For server shutdown. */
export function closeAllRelays() {
  for (const r of [...live]) r.close();
}
