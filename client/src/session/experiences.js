// Experiences (Second Life's scripted permission sets): what the desktop
// viewer's Experiences floater, experience profile and script editor do, over
// the region's capabilities (llexperiencecache.cpp):
//   GetExperienceInfo        GET  <cap>/id/?page_size=N&public_id=<id>&…  -> { experience_keys, error_ids }
//   FindExperienceByName     GET  <cap>?page=N&page_size=30&query=…       -> { experience_keys, next_page_url }
//   GetExperiences           GET                                           -> { experiences, blocked } (the avatar's choices)
//   AgentExperiences         GET  -> { experience_ids, purchase? } (owned); POST (no body) acquires a new one
//   GetAdminExperiences, GetCreatorExperiences  GET -> { experience_ids }
//   GroupExperiences         GET  <cap>?<group id>                         -> { experience_ids }
//   ExperiencePreferences    GET  <cap>?<id>, PUT { <id>: { permission } }, DELETE <cap>?<id>
//   IsExperienceAdmin, IsExperienceContributor  GET <cap>?experience_id=<id> -> { status }
//   UpdateExperience         POST the profile                              -> { experience_keys, removed }
//   RegionExperiences        GET, POST { allowed, blocked, trusted }       (the estate's lists)
//   GetMetadata              POST { object-id, item-id, fields: ["experience"] } -> { experience }
import { LLSD, toXML, fromXML, parseAny } from "../net/llsd.js";

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An experience's `properties` bits (LLExperienceCache::PROPERTY_*). */
export const XP = { INVALID: 1 << 0, PRIVILEGED: 1 << 3, GRID: 1 << 4, PRIVATE: 1 << 5, DISABLED: 1 << 6, SUSPENDED: 1 << 7 };
/** Maturity as the grid numbers it (SIM_ACCESS_*). */
export const MATURITY = { general: 13, moderate: 21, adult: 42 };
const MATURITY_NAME = { 13: "general", 21: "moderate", 42: "adult" };
/** The avatar's choice about an experience, as ExperiencePreferences spells it. */
export const PERMISSION = { allow: "Allow", block: "Block" };

const INFO_BATCH = 50; // ids in one GetExperienceInfo URL (the desktop viewer keeps URLs under 3000 characters)
const INFO_FRESH_MS = 120_000;
export const SEARCH_PAGE_SIZE = 30;

const ids = (list) => (Array.isArray(list) ? list.map((x) => String(x).toLowerCase()).filter((x) => UUID.test(x) && x !== NULL_UUID) : []);

/** `extended_metadata`: LLSD XML in a string, holding the marketplace link and the logo. */
export function parseMetadata(text) {
  if (!text || typeof text !== "string") return {};
  try {
    const v = fromXML(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The same, written as the desktop viewer writes it (<llsd>…</llsd>, the logo as a UUID). */
export function formatMetadata(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) out[k] = k === "logo" && UUID.test(String(v)) ? LLSD.uuid(String(v)) : v;
  return toXML(out).replace(/^<\?xml[^>]*\?>/, "");
}

/** An experience as the grid sends it -> plain fields. */
export function experienceView(x) {
  const props = Number(x.properties) || 0;
  const meta = parseMetadata(x.extended_metadata);
  const real = (id) => (id && id !== NULL_UUID ? String(id).toLowerCase() : null);
  return {
    id: String(x.public_id).toLowerCase(),
    name: String(x.name ?? ""),
    description: String(x.description ?? ""),
    owner: real(x.agent_id),
    group: real(x.group_id),
    maturity: MATURITY_NAME[Number(x.maturity)] || String(x.maturity ?? ""),
    enabled: !(props & XP.DISABLED),
    private: !!(props & XP.PRIVATE),
    gridWide: !!(props & XP.GRID),
    privileged: !!(props & XP.PRIVILEGED),
    suspended: !!(props & XP.SUSPENDED),
    location: String(x.slurl ?? ""),
    marketplace: String(meta.marketplace ?? ""),
    logo: real(meta.logo),
    ...(x.quota !== undefined ? { quota: Number(x.quota) } : {}),
  };
}

export class Experiences {
  constructor(agent) {
    this.agent = agent;
    this.cache = new Map(); // id -> { at, raw }
  }

  capOf(name, region) {
    return (region || this.agent.region)?.caps?.[name] || null;
  }

  /** Whether the region the account is in knows experiences at all. */
  get available() {
    return !!this.capOf("GetExperienceInfo");
  }

  need(name, region) {
    const cap = this.capOf(name, region);
    if (!cap) throw new Error(`The region offers no ${name} capability`);
    return cap;
  }

  /** One request; the grid's own words when it refuses. */
  async call(url, { method = "GET", body } = {}) {
    const r = await this.agent.caps.request(url, { method, ...(body !== undefined ? { body } : {}) });
    let data;
    try {
      data = parseAny(r.bytes);
    } catch {
      data = undefined;
    }
    if (!r.ok) {
      const said = data && typeof data === "object" ? data.message || data.error || data.error_description : "";
      throw Object.assign(new Error(said ? `${said} (HTTP ${r.status})` : `HTTP ${r.status}`), { status: r.status });
    }
    return data && typeof data === "object" ? data : {};
  }

  // ---- reading ----------------------------------------------------------------
  /** Experiences by id -> Map(id -> raw experience); the ones the grid does not know are left out. */
  async info(list, { fresh = false } = {}) {
    const want = [...new Set(ids(list))];
    const out = new Map();
    const ask = [];
    const now = Date.now();
    for (const id of want) {
      const c = this.cache.get(id);
      if (c && !fresh && now - c.at < INFO_FRESH_MS) out.set(id, c.raw);
      else ask.push(id);
    }
    if (ask.length) {
      const base = `${this.need("GetExperienceInfo").replace(/\/?$/, "/")}id/`;
      for (let i = 0; i < ask.length; i += INFO_BATCH) {
        const part = ask.slice(i, i + INFO_BATCH);
        const res = await this.call(`${base}?page_size=${part.length}&${part.map((id) => `public_id=${id}`).join("&")}`);
        for (const x of res.experience_keys || []) {
          if (!x?.public_id || x.DoesNotExist) continue;
          const id = String(x.public_id).toLowerCase();
          this.cache.set(id, { at: Date.now(), raw: x });
          out.set(id, x);
        }
      }
    }
    return out;
  }

  /** One experience (raw), or null when the grid knows none with that id. */
  async get(id, opts) {
    const key = String(id).toLowerCase();
    return (await this.info([key], opts)).get(key) || null;
  }

  /** Search by name: { results: [raw…], more }. Pages count from 1. */
  async find(query, page = 1) {
    const res = await this.call(`${this.need("FindExperienceByName")}?page=${Math.max(1, page | 0)}&page_size=${SEARCH_PAGE_SIZE}&query=${encodeURIComponent(query)}`);
    const results = (res.experience_keys || []).filter((x) => x?.public_id && !x.DoesNotExist);
    for (const x of results) this.cache.set(String(x.public_id).toLowerCase(), { at: Date.now(), raw: x });
    return { results, more: res.next_page_url !== undefined };
  }

  async idList(capName, suffix = "") {
    const res = await this.call(this.need(capName) + suffix);
    return { ids: ids(res.experience_ids), res };
  }

  /** The experiences the account owns; `canAcquire`: the grid offers it one more (a Premium benefit). */
  async owned() {
    const { ids: list, res } = await this.idList("AgentExperiences");
    return { ids: list, canAcquire: res.purchase !== undefined };
  }
  /**
   * Take the experience the grid offers the account (the Experiences window's
   * Acquire an Experience: a POST without a body to AgentExperiences). Resolves
   * to the new experience's id. It cannot be given back.
   */
  async acquire() {
    const before = await this.owned();
    if (!before.canAcquire) throw new Error("The grid offers this account no new experience");
    const res = await this.call(this.need("AgentExperiences"), { method: "POST", body: null });
    let now = ids(res.experience_ids);
    let fresh = now.filter((id) => !before.ids.includes(id));
    if (!fresh.length) {
      // an answer without the list: ask what the account owns now
      now = (await this.owned()).ids;
      fresh = now.filter((id) => !before.ids.includes(id));
    }
    if (!fresh.length) throw new Error(res.message || res.error || "The grid made no new experience");
    return fresh[0];
  }
  async admin() {
    return (await this.idList("GetAdminExperiences")).ids;
  }
  /** The ones the account may compile scripts for. */
  async contributor() {
    return (await this.idList("GetCreatorExperiences")).ids;
  }
  async ofGroup(groupId) {
    return (await this.idList("GroupExperiences", `?${groupId}`)).ids;
  }

  /** What the avatar itself allowed and blocked. */
  async choices() {
    const res = await this.call(this.need("GetExperiences"));
    return { allowed: ids(res.experiences), blocked: ids(res.blocked) };
  }

  async flag(capName, id) {
    const res = await this.call(`${this.need(capName)}?experience_id=${id}`);
    return !!res.status;
  }
  isAdmin(id) {
    return this.flag("IsExperienceAdmin", id);
  }
  isContributor(id) {
    return this.flag("IsExperienceContributor", id);
  }

  // ---- the avatar's choice ------------------------------------------------------
  static choiceIn(res, id) {
    const key = Object.keys(res || {}).find((k) => k.toLowerCase() === id);
    const p = String((key ? res[key]?.permission : res?.permission) || "").toLowerCase();
    return p === "allow" || p === "block" ? p : "none";
  }

  /** "allow", "block" or "none". */
  async permission(id) {
    const key = String(id).toLowerCase();
    return Experiences.choiceIn(await this.call(`${this.need("ExperiencePreferences")}?${key}`), key);
  }

  /** Allow or block an experience for this avatar, or forget the choice ("forget"). Resolves to what it is now. */
  async setPermission(id, choice) {
    const key = String(id).toLowerCase();
    const cap = this.need("ExperiencePreferences");
    if (choice === "forget") {
      await this.call(`${cap}?${key}`, { method: "DELETE" });
      return "none";
    }
    if (!PERMISSION[choice]) throw new Error(`permission is allow, block or forget, not "${choice}"`);
    const res = await this.call(cap, { method: "PUT", body: { [key]: { permission: PERMISSION[choice] } } });
    const now = Experiences.choiceIn(res, key);
    return now === "none" ? choice : now;
  }

  // ---- editing a profile --------------------------------------------------------
  /**
   * Change an experience's profile, as its profile floater's Save does: `changes`
   * holds any of name, description, maturity (13/21/42), slurl, group (an id, or
   * null for none), enabled, private, marketplace, logo (an id, or null). The rest
   * stays as it is. Resolves to { raw, refused }: the experience as the grid has
   * it now, and the fields it did not take ({ field: { error_tag, extra_info } }).
   */
  async update(id, changes) {
    const key = String(id).toLowerCase();
    const cur = await this.get(key, { fresh: true });
    if (!cur) throw new Error("The grid knows no experience with that id");
    const meta = parseMetadata(cur.extended_metadata);
    if (changes.marketplace !== undefined) meta.marketplace = String(changes.marketplace);
    if (changes.logo !== undefined) meta.logo = changes.logo || NULL_UUID;
    let props = Number(cur.properties) || 0;
    if (changes.enabled !== undefined) props = changes.enabled ? props & ~XP.DISABLED : props | XP.DISABLED;
    if (changes.private !== undefined) props = changes.private ? props | XP.PRIVATE : props & ~XP.PRIVATE;
    const group = changes.group !== undefined ? changes.group || NULL_UUID : cur.group_id || NULL_UUID;
    const res = await this.call(this.need("UpdateExperience"), {
      method: "POST",
      body: {
        public_id: LLSD.uuid(key),
        name: String(changes.name ?? cur.name ?? ""),
        description: String(changes.description ?? cur.description ?? ""),
        slurl: String(changes.slurl ?? cur.slurl ?? ""),
        maturity: LLSD.int(changes.maturity ?? cur.maturity ?? MATURITY.general),
        extended_metadata: formatMetadata(meta),
        properties: LLSD.int(props),
        group_id: LLSD.uuid(group),
      },
    });
    const raw = (res.experience_keys || []).find((x) => String(x?.public_id).toLowerCase() === key);
    if (!raw) throw new Error(res.message || res.error || "The grid did not confirm the change");
    this.cache.set(key, { at: Date.now(), raw });
    const refused = {};
    for (const [field, why] of Object.entries(res.removed || {})) if (field !== "public_id") refused[field] = why;
    return { raw, refused };
  }

  // ---- the estate's lists -------------------------------------------------------
  static regionLists(res) {
    return { allowed: ids(res.allowed), blocked: ids(res.blocked), trusted: ids(res.trusted), ...(res.default && res.default !== NULL_UUID ? { default: String(res.default).toLowerCase() } : {}) };
  }

  /** The region's (its estate's) experiences: allowed, blocked and trusted ("key") ones. */
  async region(region) {
    return Experiences.regionLists(await this.call(this.need("RegionExperiences", region)));
  }

  /** Replace them (estate owners and managers): resolves to the lists as the grid has them now. */
  async setRegion(region, { allowed, blocked, trusted }) {
    const wrap = (list) => ids(list).map((id) => LLSD.uuid(id));
    const res = await this.call(this.need("RegionExperiences", region), { method: "POST", body: { allowed: wrap(allowed), blocked: wrap(blocked), trusted: wrap(trusted) } });
    return Experiences.regionLists(res);
  }

  // ---- scripts ------------------------------------------------------------------
  /** The experience a script in a prim was compiled for (its id), or null. */
  async ofScript(region, objectId, itemId) {
    const cap = this.capOf("GetMetadata", region);
    if (!cap) return null;
    const res = await this.call(cap, { method: "POST", body: { "object-id": LLSD.uuid(objectId), "item-id": LLSD.uuid(itemId), fields: ["experience"] } });
    const id = String(res.experience || "").toLowerCase();
    return UUID.test(id) && id !== NULL_UUID ? id : null;
  }
}
