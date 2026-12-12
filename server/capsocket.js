// Capability requests over one WebSocket (/ws/caps).
//
// Browsers open at most 6 HTTP/1.1 connections to a server. Every region the
// viewer is connected to keeps an event-queue long poll open (up to 90 s), so
// with a few regions those polls took every connection and texture and mesh
// downloads (/api/asset) stalled behind them. Over this socket any number of
// requests run at once without using an HTTP connection.
//
// Client -> server (text):  { id, url, method, headers, body64, timeout } | { cancel: id }
// Server -> client (text):  { id, status, headers, body64 }
import { WebSocketServer } from "ws";

const MAX_REQUEST = 8 * 1024 * 1024;
const MAX_INFLIGHT = 256;
const ALLOWED_HEADERS = ["content-type", "accept", "range"];

export function attachCapSocket(server, { path = "/ws/caps", authorize, callCap }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST * 1.4 });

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
    const inflight = new Map(); // id -> AbortController
    const reply = (msg) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };

    ws.on("message", async (data, isBinary) => {
      if (isBinary) return;
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m.cancel !== undefined) {
        inflight.get(m.cancel)?.abort();
        return;
      }
      const id = m.id;
      if (id === undefined || typeof m.url !== "string") return;
      if (inflight.size >= MAX_INFLIGHT) return reply({ id, status: 503, headers: {}, body64: "" });
      const method = String(m.method || "POST").toUpperCase();
      if (!["GET", "POST", "PUT", "DELETE", "PATCH"].includes(method)) return reply({ id, status: 400, headers: {}, body64: "" });
      const headers = {};
      for (const h of ALLOWED_HEADERS) if (typeof m.headers?.[h] === "string") headers[h] = m.headers[h];
      const body = method === "GET" || method === "DELETE" || !m.body64 ? undefined : Buffer.from(m.body64, "base64");
      const ac = new AbortController();
      inflight.set(id, ac);
      try {
        const r = await callCap({ target: m.url, method, headers, body, timeout: Number(m.timeout) || 90_000, signal: ac.signal });
        if (!r.aborted) reply({ id, status: r.status, headers: r.headers, body64: r.body.toString("base64") });
      } finally {
        inflight.delete(id);
      }
    });

    const closeAll = () => {
      for (const ac of inflight.values()) ac.abort();
      inflight.clear();
    };
    ws.on("close", closeAll);
    ws.on("error", closeAll);
  });

  return wss;
}
