// Legacy search ("directory"), as in the desktop viewer's search window: people,
// groups, places, land sales, events and classifieds, plus the detail lookups
// used to teleport to a result or show a profile.
import { stringToBytes, bytesToString } from "../net/codec.js";
import { randomUUID, NULL_UUID } from "../net/uuid.js";

export const DFQ = {
  PEOPLE: 1 << 0,
  ONLINE: 1 << 1,
  EVENTS: 1 << 3,
  GROUPS: 1 << 4,
  DATE_EVENTS: 1 << 5,
  FOR_SALE: 1 << 7,
  DWELL_SORT: 1 << 10,
  SORT_ASC: 1 << 15,
  PRICE_SORT: 1 << 16,
  PER_METER_SORT: 1 << 17,
  AREA_SORT: 1 << 18,
  NAME_SORT: 1 << 19,
  LIMIT_BY_PRICE: 1 << 20,
  LIMIT_BY_AREA: 1 << 21,
  INC_PG: 1 << 24,
  INC_MATURE: 1 << 25,
  INC_ADULT: 1 << 26,
};
export const LAND_TYPE = { ALL: 0xffffffff, AUCTION: 1 << 1, MAINLAND: 1 << 3, ESTATE: 1 << 4 };
const CLASSIFIED_INC = { PG: 1 << 2, MATURE: 1 << 3, ADULT: 1 << 6 };
export const PAGE_SIZE = 100;

export const PLACE_CATEGORIES = [
  [-1, "Any category"], [1, "Linden location"], [3, "Arts and culture"], [4, "Business"], [5, "Educational"], [6, "Gaming"],
  [7, "Hangout"], [8, "Newcomer friendly"], [9, "Parks and nature"], [10, "Residential"], [11, "Shopping"], [13, "Other"], [14, "Rental"],
];
export const EVENT_CATEGORIES = [
  [0, "Any category"], [18, "Discussion"], [19, "Sports"], [20, "Live music"], [22, "Commercial"], [23, "Nightlife/Entertainment"],
  [24, "Games/Contests"], [25, "Pageants"], [26, "Education"], [27, "Arts and culture"], [28, "Charity/Support groups"], [29, "Miscellaneous"],
];
export const CLASSIFIED_CATEGORIES = [
  [0, "Any category"], [1, "Shopping"], [2, "Land rental"], [3, "Property rental"], [4, "Special attraction"], [5, "New products"],
  [6, "Employment"], [7, "Wanted"], [8, "Service"], [9, "Personal"],
];

const s = (b) => bytesToString(b);

/** AvatarPropertiesReply Flags. */
export const PROFILE_FLAG = { ALLOW_PUBLISH: 1, MATURE_PUBLISH: 2, IDENTIFIED: 4, TRANSACTED: 8, ONLINE: 16, AGE_VERIFIED: 32 };
/** Interests: the bits of WantToMask and SkillsMask, in the desktop viewer's order. */
export const WANT_TO = ["Build", "Explore", "Meet", "Group", "Buy", "Sell", "Be hired", "Hire"];
export const SKILLS = ["Textures", "Architecture", "Event planning", "Modeling", "Scripting", "Custom characters"];
export const maskNames = (mask, names) => names.filter((_, i) => mask & (1 << i));
/** The other way: names back to a mask. */
export const maskOf = (list, names) => list.reduce((m, n) => (names.includes(n) ? m | (1 << names.indexOf(n)) : m), 0) >>> 0;

/** Classified flags as the desktop viewer writes and reads them (llclassifiedflags). */
export const CLASSIFIED_FLAG = { MATURE: 1 << 1, INC_PG: 1 << 2, INC_MATURE: 1 << 3, AUTO_RENEW: 1 << 5 };
export const classifiedFlags = ({ mature = false, autoRenew = false } = {}) => (mature ? CLASSIFIED_FLAG.INC_MATURE : CLASSIFIED_FLAG.INC_PG) | (autoRenew ? CLASSIFIED_FLAG.AUTO_RENEW : 0);
export const readClassifiedFlags = (f = 0) => ({ mature: !!(f & (CLASSIFIED_FLAG.MATURE | CLASSIFIED_FLAG.INC_MATURE)), autoRenew: !!(f & CLASSIFIED_FLAG.AUTO_RENEW) });
/** The least a new classified costs in Second Life. */
export const MIN_CLASSIFIED_PRICE = 50;

/** A string as a message field of at most `max` bytes (with its closing zero), cut on a character boundary. */
export function fitBytes(text, max) {
  let b = stringToBytes(String(text ?? ""), false);
  if (b.length > max - 1) {
    let n = max - 1;
    while (n > 0 && (b[n] & 0xc0) === 0x80) n--; // don't split a UTF-8 sequence
    b = b.subarray(0, n);
  }
  const out = new Uint8Array(b.length + 1);
  out.set(b);
  return out;
}

/** BornOn ("M/D/YYYY") to an age such as "3 years, 2 months"; "" if it can't be read. */
export function ageOf(born, now = new Date()) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(born || "").trim());
  if (!m) return "";
  const d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  let months = (now.getFullYear() - d.getFullYear()) * 12 + now.getMonth() - d.getMonth();
  if (now.getDate() < d.getDate()) months--;
  if (months < 0) return "";
  const plural = (n, w) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  if (months === 0) return plural(Math.max(0, Math.floor((now - d) / 86400000)), "day") || "today";
  return [plural(Math.floor(months / 12), "year"), plural(months % 12, "month")].filter(Boolean).join(", ");
}

export class Directory {
  constructor(agent) {
    this.agent = agent;
    this.queries = new Map(); // queryId -> { kind, results, onUpdate, done }
    this.waiters = new Map(); // "Kind:id" -> resolve
    this.profiles = new Map(); // avatar id -> profile being gathered (see profile())
    agent.on("directory", (name, b) => this.onReply(name, b));
  }

  ad() {
    return { AgentID: this.agent.agentId, SessionID: this.agent.sessionId };
  }

  maturity({ pg = true, mature = true, adult = false } = {}) {
    return (pg ? DFQ.INC_PG : 0) | (mature ? DFQ.INC_MATURE : 0) | (adult ? DFQ.INC_ADULT : 0);
  }

  /** Start a query; `onUpdate(results, done)` is called as reply packets arrive. */
  start(kind, send, onUpdate) {
    const id = randomUUID();
    const q = { kind, results: [], onUpdate, timer: null };
    this.queries.set(id, q);
    const finish = () => {
      q.timer = null;
      q.onUpdate?.(q.results, true);
    };
    q.timer = setTimeout(finish, 6000);
    q.bump = () => {
      clearTimeout(q.timer);
      q.timer = setTimeout(finish, 1200); // replies come in bursts; settle shortly after the last
    };
    send(id);
    return () => {
      clearTimeout(q.timer);
      this.queries.delete(id);
    };
  }

  findQuery(text, flags, start, kind, onUpdate) {
    return this.start(kind, (id) => this.agent.region.circuit.send("DirFindQuery", {
      AgentData: this.ad(),
      QueryData: { QueryID: id, QueryText: stringToBytes(text), QueryFlags: flags >>> 0, QueryStart: start },
    }, true), onUpdate);
  }

  people(text, start, onUpdate) {
    return this.findQuery(text, DFQ.PEOPLE, start, "people", onUpdate);
  }

  groups(text, start, opts, onUpdate) {
    return this.findQuery(text, DFQ.GROUPS | this.maturity(opts), start, "groups", onUpdate);
  }

  /** mode "u" = ongoing and upcoming, or a day offset ("0" today, "1" tomorrow...). */
  events(text, start, { mode = "u", category = 0, ...opts } = {}, onUpdate) {
    return this.findQuery(`${mode}|${category}|${text}`, DFQ.DATE_EVENTS | this.maturity(opts), start, "events", onUpdate);
  }

  places(text, start, { category = -1, ...opts } = {}, onUpdate) {
    return this.start("places", (id) => this.agent.region.circuit.send("DirPlacesQuery", {
      AgentData: this.ad(),
      QueryData: { QueryID: id, QueryText: stringToBytes(text), QueryFlags: (this.maturity(opts) | DFQ.DWELL_SORT) >>> 0, Category: category, SimName: stringToBytes(""), QueryStart: start },
    }, true), onUpdate);
  }

  classifieds(text, start, { category = 0, pg = true, mature = true, adult = false } = {}, onUpdate) {
    const flags = (pg ? CLASSIFIED_INC.PG : 0) | (mature ? CLASSIFIED_INC.MATURE : 0) | (adult ? CLASSIFIED_INC.ADULT : 0);
    return this.start("classifieds", (id) => this.agent.region.circuit.send("DirClassifiedQuery", {
      AgentData: this.ad(),
      QueryData: { QueryID: id, QueryText: stringToBytes(text), QueryFlags: flags, Category: category, QueryStart: start },
    }, true), onUpdate);
  }

  land(start, { type = LAND_TYPE.ALL, maxPrice = 0, minArea = 0, sort = "price", ...opts } = {}, onUpdate) {
    let flags = this.maturity(opts);
    flags |= { name: DFQ.NAME_SORT, price: DFQ.PRICE_SORT | DFQ.SORT_ASC, sqm: DFQ.PER_METER_SORT | DFQ.SORT_ASC, area: DFQ.AREA_SORT }[sort] || 0;
    if (maxPrice > 0) flags |= DFQ.LIMIT_BY_PRICE;
    if (minArea > 0) flags |= DFQ.LIMIT_BY_AREA;
    return this.start("land", (id) => this.agent.region.circuit.send("DirLandQuery", {
      AgentData: this.ad(),
      QueryData: { QueryID: id, QueryFlags: flags >>> 0, SearchType: type >>> 0, Price: maxPrice, Area: minArea, QueryStart: start },
    }, true), onUpdate);
  }

  onReply(name, b) {
    if (this.onProfilePart(name, b)) return;
    const qid = b.QueryData?.[0]?.QueryID || b.AgentData?.[0]?.QueryID;
    const q = qid && this.queries.get(qid);
    if (q) {
      const rows = (b.QueryReplies || b.Data || []).map((r) => this.row(name, r)).filter(Boolean);
      q.results.push(...rows);
      q.bump();
      q.onUpdate?.(q.results, false);
      return;
    }
    // detail replies
    const d = b.Data?.[0] || b.EventData?.[0] || b.PropertiesData?.[0] || b.GroupData?.[0];
    let key = null, value = null;
    switch (name) {
      case "ParcelInfoReply":
        key = `parcel:${d.ParcelID}`;
        value = { id: d.ParcelID, name: s(d.Name), desc: s(d.Desc), sim: s(d.SimName), global: [d.GlobalX, d.GlobalY, d.GlobalZ], area: d.ActualArea, snapshot: d.SnapshotID, dwell: d.Dwell, salePrice: d.SalePrice, owner: d.OwnerID };
        break;
      case "EventInfoReply":
        key = `event:${d.EventID}`;
        value = { id: d.EventID, name: s(d.Name), creator: s(d.Creator), category: s(d.Category), desc: s(d.Desc), date: s(d.Date), duration: d.Duration, cover: d.Cover, sim: s(d.SimName), global: d.GlobalPos };
        break;
      case "ClassifiedInfoReply":
        key = `classified:${d.ClassifiedID}`;
        value = {
          id: d.ClassifiedID, name: s(d.Name), desc: s(d.Desc), sim: s(d.SimName), global: d.PosGlobal, parcel: s(d.ParcelName), price: d.PriceForListing, snapshot: d.SnapshotID, creator: d.CreatorID,
          category: d.Category, flags: d.ClassifiedFlags, parcelId: d.ParcelID, estate: d.ParentEstate, created: d.CreationDate, expires: d.ExpirationDate,
        };
        break;
      case "AvatarPropertiesReply": {
        const a = b.AgentData[0];
        key = `avatar:${a.AvatarID}`;
        value = {
          id: a.AvatarID, about: s(d.AboutText), born: s(d.BornOn), image: d.ImageID, partner: d.PartnerID, url: s(d.ProfileURL), flags: d.Flags,
          flAbout: s(d.FLAboutText), flImage: d.FLImageID, charter: s(d.CharterMember),
        };
        this.profilePart(a.AvatarID, "properties", value);
        break;
      }
      case "GroupProfileReply":
        key = `group:${d.GroupID}`;
        value = { id: d.GroupID, name: s(d.Name), charter: s(d.Charter), founder: d.FounderID, members: d.GroupMembershipCount, fee: d.MembershipFee, open: d.OpenEnrollment, insignia: d.InsigniaID };
        break;
      default:
        return;
    }
    const w = this.waiters.get(key);
    if (w) {
      this.waiters.delete(key);
      w(value);
    }
  }

  row(name, r) {
    switch (name) {
      case "DirPeopleReply":
        if (!r.AgentID || r.AgentID === NULL_UUID) return null;
        return { kind: "person", id: r.AgentID, name: fullName(s(r.FirstName), s(r.LastName)), online: r.Online, group: s(r.Group) };
      case "AvatarPickerReply":
        if (!r.AvatarID || r.AvatarID === NULL_UUID) return null;
        return { kind: "person", id: r.AvatarID, name: fullName(s(r.FirstName), s(r.LastName)) };
      case "DirGroupsReply":
        if (!r.GroupID || r.GroupID === NULL_UUID) return null;
        return { kind: "group", id: r.GroupID, name: s(r.GroupName), members: r.Members };
      case "DirEventsReply":
        if (!r.EventID) return null;
        return { kind: "event", id: r.EventID, name: s(r.Name), date: s(r.Date), time: r.UnixTime, owner: r.OwnerID, flags: r.EventFlags };
      case "DirPlacesReply":
        if (!r.ParcelID || r.ParcelID === NULL_UUID) return null;
        return { kind: "place", id: r.ParcelID, name: s(r.Name), traffic: r.Dwell, forSale: r.ForSale };
      case "DirClassifiedReply":
        if (!r.ClassifiedID || r.ClassifiedID === NULL_UUID) return null;
        return { kind: "classified", id: r.ClassifiedID, name: s(r.Name), price: r.PriceForListing };
      case "DirLandReply":
        if (!r.ParcelID || r.ParcelID === NULL_UUID) return null;
        return { kind: "land", id: r.ParcelID, name: s(r.Name), price: r.SalePrice, area: r.ActualArea, auction: r.Auction };
      default:
        return null;
    }
  }

  // ---- details ---------------------------------------------------------------------
  wait(key, send, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(key);
        reject(new Error("No answer from the simulator"));
      }, timeout);
      this.waiters.set(key, (v) => {
        clearTimeout(t);
        resolve(v);
      });
      send();
    });
  }

  parcel(id) {
    return this.wait(`parcel:${id}`, () => this.agent.region.circuit.send("ParcelInfoRequest", { AgentData: this.ad(), Data: { ParcelID: id } }, true));
  }

  event(id) {
    return this.wait(`event:${id}`, () => this.agent.region.circuit.send("EventInfoRequest", { AgentData: this.ad(), EventData: { EventID: id } }, true));
  }

  classified(id) {
    return this.wait(`classified:${id}`, () => this.agent.region.circuit.send("ClassifiedInfoRequest", { AgentData: this.ad(), Data: { ClassifiedID: id } }, true));
  }

  avatar(id) {
    return this.wait(`avatar:${id}`, () => this.agent.region.circuit.send("AvatarPropertiesRequest", { AgentData: { ...this.ad(), AvatarID: id } }, true));
  }

  // ---- full profile ----------------------------------------------------------------
  /**
   * Everything the desktop viewer's profile shows, gathered as the parts arrive.
   * AvatarPropertiesRequest brings properties, interests and groups; picks,
   * classifieds and notes are asked for with GenericMessage. `onUpdate(profile)`
   * runs after each part; a part that never comes stays undefined, and
   * `profile.done` is set when the wait is over. Returns a cancel function.
   */
  profile(id, onUpdate, timeout = 8000) {
    this.profiles.get(id)?.cancel();
    const e = { data: { id }, onUpdate };
    e.cancel = () => {
      clearTimeout(e.timer);
      if (this.profiles.get(id) === e) this.profiles.delete(id);
    };
    e.timer = setTimeout(() => {
      e.data.done = true;
      e.onUpdate?.({ ...e.data });
      e.cancel();
    }, timeout);
    this.profiles.set(id, e);
    this.agent.region.circuit.send("AvatarPropertiesRequest", { AgentData: { ...this.ad(), AvatarID: id } }, true);
    this.generic("avatarpicksrequest", [id]);
    this.generic("avatarclassifiedsrequest", [id]);
    if (id !== this.agent.agentId) this.generic("avatarnotesrequest", [id]);
    return e.cancel;
  }

  generic(method, params) {
    this.agent.region.circuit.send("GenericMessage", {
      AgentData: { ...this.ad(), TransactionID: NULL_UUID },
      MethodData: { Method: stringToBytes(method), Invoice: NULL_UUID },
      ParamList: params.map((p) => ({ Parameter: stringToBytes(p) })),
    }, true);
  }

  profilePart(id, part, value, append = false) {
    const e = this.profiles.get(id);
    if (!e) return;
    // groups, picks and classifieds can come in more than one packet
    e.data[part] = append && Array.isArray(e.data[part]) ? [...e.data[part], ...value] : value;
    e.onUpdate?.({ ...e.data });
  }

  /** The profile's replies other than AvatarPropertiesReply; true if it was one. */
  onProfilePart(name, b) {
    const a = b.AgentData?.[0] || {};
    const live = (list, idField) => (list || []).filter((r) => r[idField] && r[idField] !== NULL_UUID);
    switch (name) {
      case "AvatarInterestsReply": {
        const d = b.PropertiesData[0];
        this.profilePart(a.AvatarID, "interests", {
          wantTo: maskNames(d.WantToMask, WANT_TO), wantToText: s(d.WantToText),
          skills: maskNames(d.SkillsMask, SKILLS), skillsText: s(d.SkillsText), languages: s(d.LanguagesText),
        });
        return true;
      }
      case "AvatarGroupsReply":
        this.profilePart(a.AvatarID, "groups", live(b.GroupData, "GroupID").map((g) => ({ id: g.GroupID, name: s(g.GroupName), title: s(g.GroupTitle), insignia: g.GroupInsigniaID })), true);
        return true;
      case "AvatarPicksReply":
        this.profilePart(a.TargetID, "picks", live(b.Data, "PickID").map((p) => ({ id: p.PickID, name: s(p.PickName) })), true);
        return true;
      case "AvatarClassifiedReply":
        this.profilePart(a.TargetID, "classifieds", live(b.Data, "ClassifiedID").map((c) => ({ id: c.ClassifiedID, name: s(c.Name) })), true);
        return true;
      case "AvatarNotesReply": {
        const d = b.Data[0];
        this.profilePart(d.TargetID, "notes", s(d.Notes));
        return true;
      }
      case "PickInfoReply": {
        const d = b.Data[0];
        const w = this.waiters.get(`pick:${d.PickID}`);
        if (w) {
          this.waiters.delete(`pick:${d.PickID}`);
          w({
            id: d.PickID, creator: d.CreatorID, name: s(d.Name), desc: s(d.Desc), snapshot: d.SnapshotID, parcel: s(d.User), sim: s(d.SimName), global: d.PosGlobal,
            parcelId: d.ParcelID, topPick: !!d.TopPick, sortOrder: d.SortOrder, enabled: d.Enabled !== false,
          });
        }
        return true;
      }
      default:
        return false;
    }
  }

  /** One pick's details: description, snapshot and where it is. */
  pick(creatorId, pickId) {
    return this.wait(`pick:${pickId}`, () => this.generic("pickinforequest", [creatorId, pickId]));
  }

  /** Save your private notes about someone. */
  saveNotes(id, text) {
    this.agent.region.circuit.send("AvatarNotesUpdate", { AgentData: this.ad(), Data: { TargetID: id, Notes: stringToBytes(text) } }, true);
  }

  // ---- your own profile -----------------------------------------------------------
  /** Picture, about, first life, web page and whether the profile shows in search. */
  saveProperties({ image, flImage, about = "", flAbout = "", url = "", allowPublish = true, maturePublish = false }) {
    this.agent.region.circuit.send("AvatarPropertiesUpdate", {
      AgentData: this.ad(),
      PropertiesData: {
        ImageID: image || NULL_UUID, FLImageID: flImage || NULL_UUID,
        AboutText: fitBytes(about, 65535), FLAboutText: fitBytes(flAbout, 255),
        AllowPublish: !!allowPublish, MaturePublish: !!maturePublish, ProfileURL: fitBytes(url, 255),
      },
    }, true);
  }

  /** Interests: want-to and skill names (from WANT_TO and SKILLS), their texts and languages. */
  saveInterests({ wantTo = [], wantToText = "", skills = [], skillsText = "", languages = "" }) {
    this.agent.region.circuit.send("AvatarInterestsUpdate", {
      AgentData: this.ad(),
      PropertiesData: {
        WantToMask: maskOf(wantTo, WANT_TO), WantToText: fitBytes(wantToText, 255),
        SkillsMask: maskOf(skills, SKILLS), SkillsText: fitBytes(skillsText, 255), LanguagesText: fitBytes(languages, 255),
      },
    }, true);
  }

  /** Where the agent stands, as a global position (for a new pick or classified). */
  hereGlobal() {
    const r = this.agent.region, p = this.agent.position || [128, 128, 25];
    return r ? [r.originX + p[0], r.originY + p[1], p[2]] : null;
  }

  /** Make or change a pick (a new one needs no id). The simulator fills in the parcel from the position. */
  savePick({ id, name = "", desc = "", snapshot, global, parcelId, sortOrder = 0 }) {
    const pickId = id || randomUUID();
    this.agent.region.circuit.send("PickInfoUpdate", {
      AgentData: this.ad(),
      Data: {
        PickID: pickId, CreatorID: this.agent.agentId, TopPick: false, ParcelID: parcelId || NULL_UUID,
        Name: fitBytes(name, 255), Desc: fitBytes(desc, 1023), SnapshotID: snapshot || NULL_UUID,
        PosGlobal: (global || this.hereGlobal() || [0, 0, 0]).map(Number), SortOrder: sortOrder | 0, Enabled: true,
      },
    }, true);
    return pickId;
  }

  deletePick(id) {
    this.agent.region.circuit.send("PickDelete", { AgentData: this.ad(), Data: { PickID: id } }, true);
  }

  /**
   * Make or change a classified (a new one needs no id). The grid charges
   * `price` when it is published; a price can be raised later, not lowered.
   */
  saveClassified({ id, name = "", desc = "", category = 1, snapshot, global, parcelId, estate = 0, price = MIN_CLASSIFIED_PRICE, mature = false, autoRenew = false }) {
    const classifiedId = id || randomUUID();
    this.agent.region.circuit.send("ClassifiedInfoUpdate", {
      AgentData: this.ad(),
      Data: {
        ClassifiedID: classifiedId, Category: category >>> 0, Name: fitBytes(name, 63), Desc: fitBytes(desc, 255),
        ParcelID: parcelId || NULL_UUID, ParentEstate: estate >>> 0, SnapshotID: snapshot || NULL_UUID,
        PosGlobal: (global || this.hereGlobal() || [0, 0, 0]).map(Number),
        ClassifiedFlags: classifiedFlags({ mature, autoRenew }), PriceForListing: Math.max(0, price | 0),
      },
    }, true);
    return classifiedId;
  }

  deleteClassified(id) {
    this.agent.region.circuit.send("ClassifiedDelete", { AgentData: this.ad(), Data: { ClassifiedID: id } }, true);
  }

  /** The display name, its default and when it can next change; null where the grid has no display names. */
  async displayName() {
    const cap = this.agent.region?.caps?.GetDisplayNames;
    if (!cap) return null;
    const res = await this.agent.caps.get(`${cap.replace(/\/?$/, "/")}?ids=${this.agent.agentId}`);
    const a = (res?.agents || [])[0];
    if (!a) return null;
    return {
      displayName: String(a.display_name || ""), username: String(a.username || ""),
      isDefault: !!a.is_display_name_default, nextUpdate: a.display_name_next_update ? new Date(a.display_name_next_update) : null,
    };
  }

  /**
   * Change the display name ("" goes back to the username). The answer comes on
   * the event queue (SetDisplayNameReply), which the agent emits as "display-name".
   */
  setDisplayName(oldName, newName, timeout = 15000) {
    const cap = this.agent.region?.caps?.SetDisplayName;
    if (!cap) return Promise.reject(new Error("This grid has no display names"));
    return new Promise((resolve, reject) => {
      const off = this.agent.on?.("display-name-reply", (body) => {
        clearTimeout(t);
        off?.();
        const status = Number(body?.status ?? 200);
        if (status === 200) resolve(body?.content || {});
        else reject(new Error(body?.reason || `The grid refused the name (${status})`));
      });
      const t = setTimeout(() => {
        off?.();
        reject(new Error("No answer from the grid about the display name"));
      }, timeout);
      this.agent.caps.llsd(cap, { display_name: [oldName, newName] }).catch((e) => {
        clearTimeout(t);
        off?.();
        reject(e);
      });
    });
  }

  group(id) {
    return this.wait(`group:${id}`, () => this.agent.region.circuit.send("GroupProfileRequest", { AgentData: this.ad(), GroupData: { GroupID: id } }, true));
  }

  /** Teleport to a global position (from parcel/event/classified details). */
  async teleportGlobal(sim, global) {
    const gx = Number(global[0]), gy = Number(global[1]), gz = Number(global[2]) || 30;
    const rx = Math.floor(gx / 256) * 256, ry = Math.floor(gy / 256) * 256;
    const handle = (BigInt(rx) << 32n) | BigInt(ry);
    this.agent.teleporting = true;
    this.agent.emit("teleport", { state: "start", target: sim });
    this.agent.region.circuit.send("TeleportLocationRequest", {
      AgentData: this.ad(),
      Info: { RegionHandle: handle, Position: [gx - rx, gy - ry, gz], LookAt: [1, 0, 0] },
    }, true);
  }
}

function fullName(first, last) {
  return last && last !== "Resident" ? `${first} ${last}` : first;
}
