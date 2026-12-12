// UDP for the circuit. In the browser it goes through the relay server's
// WebSocket bridge; the desktop app has its own UDP socket (NativeUdpTransport).
// Frame format both ways: [IPv4 4 bytes][port u16 BE][packet]

export class UdpTransport {
  constructor(token) {
    this.token = token;
    this.ws = null;
    this.handlers = new Map(); // "ip:port" -> fn(Uint8Array)
    this.onclose = null;
    this.bytesIn = 0;
    this.bytesOut = 0;
  }

  connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws/udp?token=${encodeURIComponent(this.token)}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("UDP relay connection failed"));
      ws.onclose = () => this.onclose?.();
      ws.onmessage = (ev) => this.receive(new Uint8Array(ev.data));
      this.ws = ws;
    });
  }

  /** One frame from the network: [IPv4 4 bytes][port u16 BE][packet]. */
  receive(b) {
    if (b.length < 7) return;
    this.bytesIn += b.length - 6;
    const key = `${b[0]}.${b[1]}.${b[2]}.${b[3]}:${(b[4] << 8) | b[5]}`;
    this.handlers.get(key)?.(b.subarray(6));
  }

  frame(ip, port, packet) {
    const out = new Uint8Array(6 + packet.length);
    const p = ip.split(".").map(Number);
    out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; out[3] = p[3];
    out[4] = port >> 8;
    out[5] = port & 0xff;
    out.set(packet, 6);
    this.bytesOut += packet.length;
    return out;
  }

  register(ip, port, fn) {
    this.handlers.set(`${ip}:${port}`, fn);
  }

  unregister(ip, port) {
    this.handlers.delete(`${ip}:${port}`);
  }

  send(ip, port, packet) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(this.frame(ip, port, packet));
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

/**
 * The desktop app's own UDP socket (Rust commands udp_open / udp_send / udp_close).
 * Same frames and interface as the relay transport.
 */
export class NativeUdpTransport extends UdpTransport {
  constructor(invoke, Channel) {
    super(null);
    this.invoke = invoke;
    this.Channel = Channel;
    this.open = false;
  }

  async connect() {
    const ch = new this.Channel();
    ch.onmessage = (msg) => this.receive(msg instanceof ArrayBuffer ? new Uint8Array(msg) : Uint8Array.from(msg));
    // one socket per session: the multi viewer runs several accounts at once
    this.id = await this.invoke("udp_open", { onPacket: ch });
    this.open = true;
  }

  send(ip, port, packet) {
    if (!this.open) return;
    // sent as a raw request body: no JSON encoding of the bytes
    this.invoke("udp_send", this.frame(ip, port, packet), { headers: { "x-udp-id": String(this.id) } }).catch((e) => console.warn("[udp]", e));
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.invoke("udp_close", { id: this.id }).catch(() => {});
    this.onclose?.();
  }
}
