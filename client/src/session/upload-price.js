// What the grid charges this account for one upload.
//
// Second Life prices uploads per account (a Premium Plus account uploads
// textures for L$0, a Basic one pays L$10, …): the login response's
// account_level_benefits gives this account's prices, and the grid refuses an
// upload whose expected_upload_cost is not that price ("The server expects a
// different upload fee"). The simulator's EconomyData PriceUpload is one flat
// price for everyone: only a fallback where the login gave no benefits.

const BENEFIT_KEYS = { texture: "texture_upload_cost", animation: "animation_upload_cost", sound: "sound_upload_cost" };
/** Pictures larger than 1024×1024 have their own price where the grid sets one. */
const LARGE_TEXTURE_AREA = 1024 * 1024;

function fee(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** This account's price for an upload of `type` from its login benefits, or null when the login gave none. */
export function benefitFee(agent, type = "texture", size = null) {
  const b = agent?.benefits;
  if (!b) return null;
  if (type === "texture" && size?.width * size?.height > LARGE_TEXTURE_AREA) {
    const large = fee(b.large_texture_upload_cost);
    if (large !== null) return large;
  }
  return fee(b[BENEFIT_KEYS[type]]);
}

/** The simulator's flat price per upload (EconomyDataRequest), or null when unknown. */
export async function uploadPrice(agent, timeout = 4000) {
  if (agent.economy) return agent.economy.PriceUpload ?? null;
  const p = new Promise((resolve) => {
    let off = null;
    const timer = setTimeout(() => {
      off?.();
      resolve(null);
    }, timeout);
    off = agent.on("economy", (e) => {
      clearTimeout(timer);
      off();
      resolve(e?.PriceUpload ?? null);
    });
  });
  agent.region?.circuit.send("EconomyDataRequest", {}, true);
  return p;
}

/** This account's price for an upload: its benefits first, else the simulator's flat price; null when unknown. */
export async function uploadFee(agent, type = "texture", size = null) {
  return benefitFee(agent, type, size) ?? (await uploadPrice(agent).catch(() => null));
}

/** Did the grid refuse an upload because expected_upload_cost was not its price? */
export function isFeeMismatch(err) {
  const m = String(err?.message || err || "");
  return /(fee|cost|price)/i.test(m) && /(differ|expect|mismatch|incorrect|wrong|match)/i.test(m);
}

/**
 * Send an upload whose fee the grid checks: `send(fee)` makes the request with
 * expected_upload_cost = fee. When the grid refuses the fee (nothing is charged
 * then), the other prices it may want are tried in turn: a price named in its
 * answer, this account's benefit price, the simulator's flat price, and L$0.
 * A price above `balance`, or above `max` (what the user agreed to pay), is
 * never offered. Resolves to { res, fee }.
 */
export async function sendWithFee(agent, type, size, send, { first = null, balance = null, max = null } = {}) {
  const tried = new Set();
  const queue = [];
  const add = (v) => {
    const n = fee(v);
    if (n !== null && !tried.has(n) && !queue.includes(n)) queue.push(n);
  };
  add(first);
  add(benefitFee(agent, type, size));
  add(await uploadPrice(agent).catch(() => null));
  add(0);
  let last = null;
  while (queue.length) {
    const f = queue.shift();
    tried.add(f);
    if (f > 0 && balance !== null && balance < f) {
      last ??= new Error(`The upload costs L$${f} and the account has L$${balance}.`);
      continue;
    }
    if (max !== null && f > max) {
      last ??= new Error(`The grid may want L$${f}, more than the L$${max} agreed.`);
      continue;
    }
    try {
      return { res: await send(f), fee: f };
    } catch (e) {
      if (!isFeeMismatch(e)) throw e;
      last = e;
      // a price in the grid's answer ("expects L$0") goes next
      const named = String(e.message).match(/L\$\s*(\d+)/);
      if (named && !tried.has(Number(named[1]))) queue.unshift(Number(named[1]));
    }
  }
  throw new Error(`The grid refused every upload fee tried (${[...tried].map((f) => `L$${f}`).join(", ")}): ${last?.message || "no reason given"}. Nothing was charged.`);
}
