// Land media through the relay: a parcel's music stream (Shoutcast / Icecast)
// or media file, for pages that can't fetch it themselves. An HTTPS page can't
// play an http:// stream (mixed content), and video frames can only become a
// texture when the response allows it (CORS), which media hosts rarely send.
// The response is piped as it arrives (live streams never end), Range is
// passed on for seeking, and every redirect hop is checked like the first URL.
import { Readable } from "node:stream";
import { assertUrlAllowed, safeFetch } from "./netguard.js";

const MAX_REDIRECTS = 5;
const MAX_PER_SESSION = 4; // a music stream and a video, with room for a reconnect
const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

const open = new Map(); // session token -> streams open

export async function proxyStream(req, res, url, token, { fetchFn = safeFetch } = {}) {
  const target = url.searchParams.get("url") || "";
  if ((open.get(token) || 0) >= MAX_PER_SESSION) return send(res, 429, "too many media streams");
  let u;
  try {
    u = await assertUrlAllowed(target);
  } catch (e) {
    return send(res, 403, e.message);
  }
  const ac = new AbortController();
  const onClose = () => ac.abort();
  res.on("close", onClose);
  open.set(token, (open.get(token) || 0) + 1);
  try {
    let upstream;
    for (let hop = 0; ; hop++) {
      const headers = { "User-Agent": "Jitteron Multiviewer", Accept: "*/*", "Icy-MetaData": "0" };
      if (req.headers.range) headers.Range = req.headers.range;
      upstream = await fetchFn(u.toString(), { headers, redirect: "manual", signal: ac.signal });
      if (upstream.status < 300 || upstream.status >= 400) break;
      const loc = upstream.headers.get("location");
      await upstream.body?.cancel().catch(() => {});
      if (!loc || hop >= MAX_REDIRECTS) return send(res, 502, "too many redirects");
      u = await assertUrlAllowed(new URL(loc, u).toString()).catch((e) => {
        throw Object.assign(e, { status: 403 });
      });
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      return send(res, upstream.status === 404 ? 404 : 502, `upstream ${upstream.status}`);
    }
    const out = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    for (const h of PASS_HEADERS) {
      const v = upstream.headers.get(h);
      if (v) out[h] = v;
    }
    // never let a stream be shown as a page on our origin
    if (/html|xml|javascript|svg/i.test(out["content-type"] || "")) {
      await upstream.body?.cancel().catch(() => {});
      return send(res, 415, "not media");
    }
    res.writeHead(upstream.status, out);
    if (req.method === "HEAD" || !upstream.body) return res.end();
    const body = Readable.fromWeb(upstream.body);
    body.on("error", () => res.destroy());
    body.pipe(res);
    await new Promise((resolve) => res.on("close", resolve));
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 502, ac.signal.aborted ? "closed" : e.message);
  } finally {
    res.off("close", onClose);
    ac.abort();
    const n = (open.get(token) || 1) - 1;
    if (n > 0) open.set(token, n);
    else open.delete(token);
  }
}

function send(res, status, error) {
  if (res.headersSent) return res.end();
  const body = JSON.stringify({ error });
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
