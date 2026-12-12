// Saved accounts. Passwords are kept only when asked, and then as the hash the
// login protocol sends anyway ("$1$" + MD5), as desktop viewers store them.
import { md5 } from "../net/md5.js";

const KEY = "jitteron-mv.accounts";

export const ACCOUNT_DEFAULTS = {
  username: "",
  grid: "agni", // agni | aditi | custom
  loginUri: "",
  start: "last", // last | home | region
  startRegion: "",
  passHash: "", // "$1$<md5>" when the password is remembered
  autoLogin: false, // log in when the viewer starts (with a remembered password)
  autoReconnect: true,
  acceptTeleportsFrom: "", // names or UUIDs, comma-separated; "*" for anyone
  trustOwnAccounts: true, // teleport offers from the other accounts here are accepted
  acceptInventory: false,
  rlv: false, // RestrainedLove API for this account (from its next login)
  mcp: false, // AI agents may use this account through the MCP interface (mcp/)
  activeGroup: "", // the active group last chosen (a group id, the null id for none; "" not known)
};

export function hashPassword(password) {
  if (!password) return "";
  return password.startsWith("$1$") ? password : "$1$" + md5(password.slice(0, 16));
}

export function loadAccounts() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(list) ? list.map((a) => ({ ...ACCOUNT_DEFAULTS, ...a, id: a.id || crypto.randomUUID() })) : [];
  } catch {
    return [];
  }
}

export function saveAccounts(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {}
}

export function newAccount(fields = {}) {
  return { ...ACCOUNT_DEFAULTS, ...fields, id: crypto.randomUUID() };
}

export function normalizeLoginUri(u) {
  u = String(u || "").trim();
  if (!u) return u;
  if (!/^https?:\/\//.test(u)) u = "http://" + u;
  return u;
}

/** "Name" / "name.resident" / "First Last" compare equal, as grids treat them. */
export function sameName(a, b) {
  const norm = (s) => String(s || "").toLowerCase().trim().replace(/[.\s]+/g, " ").replace(/ resident$/, "");
  return norm(a) === norm(b);
}
