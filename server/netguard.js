// Guards the relay so it can only talk to public hosts (Second Life sims,
// capability servers, login servers). Private/loopback ranges are refused
// unless ALLOW_PRIVATE_NETWORKS=true (useful for a local OpenSimulator).
// RELAY_ALLOW_HOSTS lets specific private hosts through without opening the
// rest, e.g. a grid on the same private network (gateway.railway.internal).
import dns from "node:dns/promises";
import net from "node:net";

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

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}

const PRIVATE_V4 = [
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
].map(([base, bits]) => [ipv4ToInt(base), bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0]);

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return PRIVATE_V4.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

export function addressAllowed(ip) {
  return allowPrivate || allowedIps.has(ip) || !isPrivateAddress(ip);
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
