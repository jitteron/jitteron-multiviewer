// Login for the relay server: the shared login code with Node's HTTP and MD5.
// Grid login servers send no CORS headers, so the browser can't post the
// login_to_simulator request itself; the desktop app uses the same code natively.
import crypto from "node:crypto";
import { assertUrlAllowed, aliasUrl } from "./netguard.js";
import { GRIDS, buildMethodCall, parseMethodResponse, loginToSimulator as login } from "../client/src/net/login-core.js";

export { GRIDS, buildMethodCall, parseMethodResponse };

const VIEWER_CHANNEL = process.env.VIEWER_CHANNEL || "Jitteron Multiviewer";
const VIEWER_VERSION = process.env.VIEWER_VERSION || "0.1.0.1";

const md5 = (s) => crypto.createHash("md5").update(s, "utf8").digest("hex");

// VIEWER_LOGIN_URI locks this server to one grid: every login goes there,
// whatever grid the browser asked for, and the login form hides the grid
// picker (GET /api/login-config). Unset, any grid can be used.
const LOCKED_URI = (process.env.VIEWER_LOGIN_URI || "").trim();
export const LOCKED_GRID = LOCKED_URI ? { name: (process.env.VIEWER_GRID_NAME || "").trim() || "this grid", loginUri: LOCKED_URI } : null;

export function loginToSimulator(opts) {
  if (LOCKED_GRID) opts = { ...opts, grid: undefined, loginUri: LOCKED_GRID.loginUri };
  return login(opts, {
    // the address check runs on the real URL; the request may go to LOOPBACK_ALIAS (see netguard)
    fetch: (url, init) => fetch(aliasUrl(url), { ...init, headers: { ...init.headers, "User-Agent": `${VIEWER_CHANNEL}/${VIEWER_VERSION}` } }),
    md5,
    randomId: () => crypto.randomUUID(),
    assertUrl: assertUrlAllowed,
    channel: VIEWER_CHANNEL,
    version: VIEWER_VERSION,
  });
}
