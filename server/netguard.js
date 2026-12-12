// Guards the relay so it can only talk to public hosts (Second Life sims,
// capability servers, login servers). Private/loopback ranges are refused
// unless ALLOW_PRIVATE_NETWORKS=true (useful for a local OpenSimulator).
// RELAY_ALLOW_HOSTS lets specific private hosts through without opening the
// rest, e.g. a grid on the same private network (gateway.railway.internal).
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

const allowPrivate = /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE_NETWORKS || "");

const allowHosts = (process.env.RELAY_ALLOW_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
let allowedIps = new Set(allowHosts.filter((h) => net.isIP(h)));

async function resolveAllowHosts() {
  const ips = new Set();
  for (const h of allowHosts) {
    if (net.isIP(h)) {
      ips.add(h);
      continue;
    }
    try {
      for (const a of await dns.lookup(h, { all: true })) ips.add(a.address);
    } catch (e) {
      console.warn(`[relay] RELAY_ALLOW_HOSTS: cannot resolve ${h}: ${e.message}`);
    }
  }
  allowedIps = ips;
}

/** Resolve RELAY_ALLOW_HOSTS now and keep following it (private addresses change on redeploy). */
export async function initAllowHosts(refreshMs = 30_000) {
  if (!allowHosts.length) return;
  await resolveAllowHosts();
  console.log(`[relay] allowed private hosts: ${allowHosts.join(", ")} (${[...allowedIps].join(", ") || "unresolved"})`);
  setInterval(() => resolveAllowHosts(), refreshMs).unref();
}

const PRIVATE_V4 = new net.BlockList();
for (const [base, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) PRIVATE_V4.addSubnet(base, bits, "ipv4");

// IPv6 ranges that are not the public internet, or that tunnel to an IPv4
// address in a way we don't unpack (Teredo, NAT64's local-use prefix).
const PRIVATE_V6 = new net.BlockList();
for (const [base, bits] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["64:ff9b:1::", 48], // NAT64, local use
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link local
  ["fec0::", 10], // site local (deprecated)
  ["ff00::", 8], // multicast
]) PRIVATE_V6.addSubnet(base, bits, "ipv6");

/** The 8 hextets of an IPv6 address (any spelling, IPv4 tail included), or null. */
function ipv6Words(ip) {
  let s = ip.toLowerCase().split("%")[0];
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    s = s.slice(0, -v4[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === null ? [] : Array(8 - h.length - t.length).fill("0");
  const words = [...h, ...fill, ...t].map((w) => parseInt(w, 16));
  return words.length === 8 && words.every((w) => w >= 0 && w <= 0xffff) ? words : null;
}

const v4Of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/**
 * The IPv4 address an IPv6 address carries, when it reaches that IPv4 host:
 * IPv4-mapped (::ffff:a.b.c.d, the form URLs normalize to ::ffff:7f00:1),
 * IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::).
 */
export function embeddedIPv4(ip) {
  const w = ipv6Words(ip);
  if (!w) return null;
  const zeros = (n) => w.slice(0, n).every((x) => x === 0);
  if (zeros(5) && w[5] === 0xffff) return v4Of(w[6], w[7]);
  if (zeros(6) && (w[6] || w[7] > 1)) return v4Of(w[6], w[7]);
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return v4Of(w[6], w[7]);
  if (w[0] === 0x2002) return v4Of(w[1], w[2]);
  return null;
}

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return PRIVATE_V4.check(ip, "ipv4");
  if (net.isIPv6(ip)) {
    const inner = embeddedIPv4(ip);
    if (inner) return isPrivateAddress(inner);
    if (!ipv6Words(ip)) return true;
    return PRIVATE_V6.check(ip.split("%")[0], "ipv6");
  }
  return true;
}

export function addressAllowed(ip) {
  const bare = String(ip).replace(/^\[|\]$/g, "");
  return allowPrivate || allowedIps.has(bare) || !isPrivateAddress(bare);
}

/** Resolve a hostname and make sure every address is allowed. */
export async function assertHostAllowed(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (!addressAllowed(host)) throw new Error(`Address ${host} is not allowed`);
    return;
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length) throw new Error(`Cannot resolve ${host}`);
  for (const a of addrs) {
    if (!addressAllowed(a.address)) throw new Error(`Host ${host} resolves to a private address`);
  }
}

export async function assertUrlAllowed(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only http(s) URLs are allowed");
  await assertHostAllowed(u.hostname);
  return u;
}

// ---------------------------------------------------------------------------
// Outgoing HTTP for the relay. Checking a URL and then calling fetch() leaves
// two ways round the check: a redirect to a private address (fetch follows it
// unchecked), and a name that resolves to a public address for the check and
// to a private one for the connection (DNS rebinding). safeFetch checks every
// redirect hop like the first URL, and checks the addresses a name resolves to
// at the moment it connects, so what was checked is what is reached.
// ---------------------------------------------------------------------------

/** dns.lookup for http.request that refuses addresses the relay may not reach. */
export function guardedLookup(hostname, options, cb) {
  if (typeof options === "function") {
    cb = options;
    options = {};
  }
  dns.lookup(hostname, { ...options, all: true }).then(
    (addrs) => {
      if (!addrs.length) return cb(Object.assign(new Error(`Cannot resolve ${hostname}`), { code: "ENOTFOUND" }));
      if (addrs.some((a) => !addressAllowed(a.address))) return cb(Object.assign(new Error(`Host ${hostname} resolves to a private address`), { code: "EADDRBLOCKED" }));
      if (options.all) cb(null, addrs);
      else cb(null, addrs[0].address, addrs[0].family);
    },
    (e) => cb(e),
  );
}

function httpRequest(u, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const h = { ...headers };
    if (body !== undefined && body !== null && !Object.keys(h).some((k) => k.toLowerCase() === "content-length")) h["Content-Length"] = Buffer.byteLength(body);
    const req = mod.request(u, { method, headers: h, lookup: guardedLookup, signal }, resolve);
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

const NULL_BODY = new Set([204, 205, 304]);

function toResponse(res) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const status = res.statusCode;
  if (status < 200 || status > 599) {
    res.destroy();
    throw new Error(`upstream answered with status ${status}`);
  }
  const nullBody = NULL_BODY.has(status);
  if (nullBody) res.resume();
  return new Response(nullBody ? null : Readable.toWeb(res), { status, statusText: res.statusMessage || "", headers });
}

/**
 * fetch() for the relay's outgoing requests. Returns a standard Response.
 * init: { method, headers, body, signal, redirect: "follow" | "manual", maxRedirects }.
 * Requests to 127.0.0.1 go to LOOPBACK_ALIAS when it is set (aliasUrl).
 */
export async function safeFetch(rawUrl, { method = "GET", headers = {}, body, signal, redirect = "follow", maxRedirects = 5 } = {}) {
  let url = String(rawUrl);
  for (let hop = 0; ; hop++) {
    const u = await assertUrlAllowed(url);
    const res = await httpRequest(new URL(aliasUrl(u.toString())), { method, headers, body, signal });
    const loc = res.headers.location;
    if (redirect !== "follow" || res.statusCode < 300 || res.statusCode >= 400 || !loc) return toResponse(res);
    res.resume();
    if (hop >= maxRedirects) throw new Error("too many redirects");
    url = new URL(loc, u).toString();
    // as fetch does: a 303, or a 301/302 after a POST, continues as a GET without the body
    if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^content-/i.test(k)));
    }
  }
}

// LOOPBACK_ALIAS: when this relay runs in a container next to a local grid
// that hands out 127.0.0.1 addresses (sim IP, capability URLs), send that
// traffic to this host instead, e.g. host.docker.internal. Replies are mapped
// back so the browser still sees 127.0.0.1.
const loopbackAlias = process.env.LOOPBACK_ALIAS || "";
let loopbackAliasIp = null;
const isLoopbackName = (h) => h === "127.0.0.1" || h === "localhost";

export async function initLoopbackAlias() {
  if (!loopbackAlias) return;
  loopbackAliasIp = net.isIP(loopbackAlias) ? loopbackAlias : (await dns.lookup(loopbackAlias, { family: 4 })).address;
  console.log(`[relay] 127.0.0.1 traffic goes to ${loopbackAlias} (${loopbackAliasIp})`);
}

/** Destination address actually used for a UDP packet. */
export function toWireAddress(ip) {
  return loopbackAliasIp && ip === "127.0.0.1" ? loopbackAliasIp : ip;
}

/** Address reported back to the browser for a received packet. */
export function fromWireAddress(ip) {
  return loopbackAliasIp && ip === loopbackAliasIp ? "127.0.0.1" : ip;
}

/** URL actually fetched for a login/capability URL. */
export function aliasUrl(rawUrl) {
  if (!loopbackAliasIp) return rawUrl;
  const u = new URL(rawUrl);
  if (isLoopbackName(u.hostname)) u.hostname = loopbackAliasIp;
  return u.toString();
}
