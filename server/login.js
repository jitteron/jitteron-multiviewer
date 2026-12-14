// Login for the relay server: the shared login code with Node's HTTP and MD5.
// Grid login servers send no CORS headers, so the browser can't post the
// login_to_simulator request itself; the desktop app uses the same code natively.
import crypto from "node:crypto";
import { assertUrlAllowed, safeFetch } from "./netguard.js";
import { GRIDS, buildMethodCall, parseMethodResponse, loginToSimulator as login } from "../client/src/net/login-core.js";

export { GRIDS, buildMethodCall, parseMethodResponse };

const VIEWER_CHANNEL = process.env.VIEWER_CHANNEL || "Jitteron Multiviewer";
const VIEWER_VERSION = process.env.VIEWER_VERSION || "0.2.0.1";

const md5 = (s) => crypto.createHash("md5").update(s, "utf8").digest("hex");

// VIEWER_LOGIN_URI locks this server to one grid: every login goes there,
// whatever grid the browser asked for, and the login form hides the grid
// picker (GET /api/login-config). Unset, any grid can be used.
const LOCKED_URI = (process.env.VIEWER_LOGIN_URI || "").trim();
export const LOCKED_GRID = LOCKED_URI ? { name: (process.env.VIEWER_GRID_NAME || "").trim() || "this grid", loginUri: LOCKED_URI } : null;

// Which login servers this relay logs in to. A successful login hands out a
// relay token, and a token lets its holder send UDP and capability requests
// through this server. If any login URI were allowed, anyone could get a token
// by pointing the relay at a login server of their own that always says yes.
// So by default only the built-in grids (Second Life, Aditi) and the ones in
// LOGIN_URIS are used; ALLOW_ANY_GRID=true lets any login URI through (a relay
// only you can reach, e.g. for OpenSimulator grids or test/mock-grid.js).
const ALLOW_ANY_GRID = /^(1|true|yes)$/i.test(process.env.ALLOW_ANY_GRID || "");
const sameUri = (u) => {
  try {
    const x = new URL(String(u).trim());
    return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, "") || ""}${x.search}`;
  } catch {
    return null;
  }
};
const ALLOWED_URIS = new Set(
  [...Object.values(GRIDS).map((g) => g.loginUri), ...(process.env.LOGIN_URIS || "").split(",")].map(sameUri).filter(Boolean),
);

export function loginUriAllowed(uri) {
  if (ALLOW_ANY_GRID || LOCKED_GRID || !uri) return true;
  return ALLOWED_URIS.has(sameUri(uri));
}

// Overridable in tests; safeFetch checks redirects and the address connected to,
// and sends 127.0.0.1 to LOOPBACK_ALIAS when that is set.
export const deps = { fetch: safeFetch };

export function loginToSimulator(opts) {
  if (LOCKED_GRID) opts = { ...opts, grid: undefined, loginUri: LOCKED_GRID.loginUri };
  else if (opts.loginUri && !loginUriAllowed(opts.loginUri)) {
    return Promise.reject(new Error("This relay only logs in to Second Life and the grids its owner allows (LOGIN_URIS, or ALLOW_ANY_GRID=true)."));
  }
  return login(opts, {
    fetch: (url, init) => deps.fetch(url, { ...init, headers: { ...init.headers, "User-Agent": `${VIEWER_CHANNEL}/${VIEWER_VERSION}` } }),
    md5,
    randomId: () => crypto.randomUUID(),
    assertUrl: assertUrlAllowed,
    channel: VIEWER_CHANNEL,
    version: VIEWER_VERSION,
  });
}
