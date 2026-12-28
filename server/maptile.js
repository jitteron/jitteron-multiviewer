// World map tiles through the relay, for the 3D map. A page can show a tile
// from the grid's map server as a picture, but can't read its pixels or make
// it a texture: map servers send no CORS headers. Only map tile addresses are
// fetched (map-<zoom>-<x>-<y>-objects.jpg), only pictures are passed on, and
// every hop is checked like any other outgoing request (netguard).
import { safeFetch } from "./netguard.js";

const TILE_PATH = /\/map-\d{1,2}-\d{1,6}-\d{1,6}-objects\.jpg$/;
const MAX_BYTES = 2 * 1024 * 1024;

/** Whether `raw` is the address of a map tile. */
export function isMapTileUrl(raw) {
  try {
    const u = new URL(String(raw));
    return (u.protocol === "https:" || u.protocol === "http:") && !u.search && !u.username && TILE_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

export async function proxyMapTile(req, res, url, { fetchFn = safeFetch } = {}) {
  const target = url.searchParams.get("url") || "";
  if (!isMapTileUrl(target)) return send(res, 400, "not a map tile");
  try {
    const upstream = await fetchFn(target, { headers: { "User-Agent": "Jitteron Multiviewer", Accept: "image/*" } });
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      // the sea has no tiles: map servers answer 403 or 404 for them
      return send(res, upstream.status === 404 || upstream.status === 403 ? 404 : 502, `upstream ${upstream.status}`);
    }
    const type = upstream.headers.get("content-type") || "";
    if (!/^image\/(jpeg|png)\b/i.test(type)) {
      await upstream.body?.cancel().catch(() => {});
      return send(res, 415, "not a picture");
    }
    const body = Buffer.from(await upstream.arrayBuffer());
    if (body.length > MAX_BYTES) return send(res, 413, "tile too large");
    res.writeHead(200, { "Content-Type": type, "Content-Length": body.length, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  } catch (e) {
    send(res, e.status || 502, e.message);
  }
}

function send(res, status, error) {
  if (res.headersSent) return res.end();
  const body = JSON.stringify({ error });
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
