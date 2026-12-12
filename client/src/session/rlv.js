// RLV: the RestrainedLove viewer API (with the RLVa extensions Firestorm has).
//
// Scripts in objects you own send commands with llOwnerSay("@..."):
//   @behaviour[:option]=n|add      restrict (or, with an option, add an exception)
//   @behaviour[:option]=y|rem      lift it
//   @behaviour[:option]=force      do something now (attach a folder, sit, teleport…)
//   @behaviour[:option]=<channel>  answer on that chat channel (version, status, inventory…)
//   @clear[=filter]                lift this object's restrictions
// several separated by commas. Restrictions belong to the object that made
// them and go away when it does (detached, derezzed, out of the region).
//
// This module keeps the restrictions and answers what the rest of the viewer
// asks (can I fly, may this chat go out, show this name?); the agent, the
// inventory, the renderer and the UI call it at every point the API covers.
// Shared folder: #RLV under My Inventory. Commands that need a feature this
// viewer doesn't have (voice, parcel sales…) are kept and reported like any
// other, they just have nothing to restrict.

import { ATTACH_POINT_NAMES } from "./asset-text.js";
import { attachmentPointFromState } from "../world/objects.js";

export const RLV_VERSION = "3.4.3"; // API level implemented
export const RLV_VERSION_NUM = "3040300";
export const RLVA_VERSION = "2.4.2";
const NULL = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHARED_ROOT = "#RLV";
const FARTOUCH_DEFAULT = 1.5;
const SITTP_DEFAULT = 1.5;
const GC_INTERVAL_MS = 30_000;

// RLV wearable names in @getoutfit order, with the viewer's wearable type
export const RLV_WEARABLES = [
  ["gloves", 9], ["jacket", 8], ["pants", 5], ["shirt", 4], ["shoes", 6], ["skirt", 12], ["socks", 7], ["underpants", 11], ["undershirt", 10],
  ["skin", 1], ["eyes", 3], ["hair", 2], ["shape", 0], ["alpha", 13], ["tattoo", 14], ["physics", 15], ["universal", 16],
];
const WEARABLE_BY_NAME = new Map(RLV_WEARABLES);
const WEARABLE_NAME = new Map(RLV_WEARABLES.map(([n, t]) => [t, n]));
const BODYPARTS = new Set([0, 1, 2, 3]);

/** RLV attachment point names: the avatar_lad.xml names, lower case ("chest", "top right"…). */
export const RLV_POINTS = new Map(Object.entries(ATTACH_POINT_NAMES).map(([n, name]) => [Number(n), name.replace(/^HUD /, "").toLowerCase()]));
const POINT_BY_NAME = new Map([...RLV_POINTS].map(([n, name]) => [name, n]));
const MAX_POINT = Math.max(...RLV_POINTS.keys());

/** RLVa's anonymous names for @shownames, picked per avatar. */
const ANON = [
  "A resident", "This resident", "That resident", "An individual", "This individual", "That individual", "A person", "This person", "That person",
  "A stranger", "This stranger", "That stranger", "A human being", "This human being", "That human being", "An agent", "This agent", "That agent",
  "A soul", "This soul", "That soul", "Somebody", "Some people", "Someone", "Mysterious one", "An unknown being", "Unidentified one", "An unknown person",
];


/** Parse one command ("behav:option=param") into its parts (lower-cased behaviour). */
export function parseCommand(cmd) {
  const s = cmd.trim();
  if (!s) return null;
  const eq = s.indexOf("=");
  const head = eq < 0 ? s : s.slice(0, eq);
  const param = eq < 0 ? "" : s.slice(eq + 1).trim();
  const colon = head.indexOf(":");
  const behav = (colon < 0 ? head : head.slice(0, colon)).trim().toLowerCase();
  const option = colon < 0 ? "" : head.slice(colon + 1).trim();
  return { behav, option, param: param.toLowerCase(), rawParam: param };
}

export function attachPointByName(name) {
  return POINT_BY_NAME.get(String(name || "").trim().toLowerCase()) ?? null;
}

/** The attachment point named in an item or folder name: "Collar (neck)" → 39. */
export function pointFromName(name) {
  const m = String(name || "").toLowerCase().match(/\(([^()]+)\)/g);
  if (!m) return null;
  for (const g of m.reverse()) {
    const p = attachPointByName(g.slice(1, -1));
    if (p !== null) return p;
  }
  return null;
}

export function anonymName(id) {
  let h = 0;
  for (const c of String(id || "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return ANON[h % ANON.length];
}

export class Rlv {
  /**
   * @param {object} agent  the session (say, sendIM, teleport, sit, inventory…)
   */
  constructor(agent) {
    this.agent = agent;
    this.objects = new Map(); // object uuid -> { name, rules: Set("behav" | "behav:option"), missing }
    this.camState = null;
    this.gcTimer = setInterval(() => this.collectGarbage(), GC_INTERVAL_MS);
    this.gcTimer.unref?.();
    this.cache = null;
    this.hooks = {}; // set by the UI: getEnv(name)
  }

  dispose() {
    clearInterval(this.gcTimer);
  }

  log(m) {
    this.agent.log?.(`RLV: ${m}`);
  }

  // =========================================================================
  // Commands
  // =========================================================================
  /** A message from llOwnerSay that starts with "@". Returns true when it was RLV. */
  handleOwnerSay(objectId, objectName, text) {
    if (!text.startsWith("@")) return false;
    for (const part of text.slice(1).split(",")) {
      const c = parseCommand(part);
      if (!c) continue;
      try {
        this.run(objectId, objectName, c);
      } catch (e) {
        this.log(`${part}: ${e.message}`);
      }
    }
    return true;
  }

  run(objectId, objectName, { behav, option, param, rawParam }) {
    if (behav === "clear") return this.clear(objectId, option || rawParam);
    if (param === "n" || param === "add") return this.add(objectId, objectName, behav, option);
    if (param === "y" || param === "rem") return this.remove(objectId, behav, option);
    if (param === "force") return this.force(objectId, behav, option);
    if (/^-?\d+$/.test(param)) {
      const channel = Number(param);
      if (channel === 0) return; // RLV never answers on public chat
      const answer = this.query(objectId, behav, option);
      if (answer !== undefined) Promise.resolve(answer).then((a) => a !== undefined && this.reply(channel, String(a)));
      return;
    }
    this.log(`unknown parameter "${rawParam}" in @${behav}`);
  }

  reply(channel, text) {
    this.agent.sendChat(text, channel, 1);
  }

  /** Tell the user something they tried was stopped. */
  blocked(text) {
    this.agent.emit("rlv-blocked", text);
  }

  key(behav, option) {
    return option ? `${behav}:${option.toLowerCase()}` : behav;
  }

  add(objectId, objectName, behav, option) {
    // @notify and the like take their channel in the option
    let o = this.objects.get(objectId);
    if (!o) this.objects.set(objectId, (o = { name: objectName, rules: new Set(), missing: 0 }));
    o.name = objectName || o.name;
    const k = this.key(behav, option);
    if (o.rules.has(k)) return;
    o.rules.add(k);
    this.changed(`${k}=n`, objectId);
    this.applySideEffects(behav, option);
  }

  remove(objectId, behav, option) {
    const o = this.objects.get(objectId);
    const k = this.key(behav, option);
    if (!o?.rules.delete(k)) return;
    if (!o.rules.size) this.objects.delete(objectId);
    this.changed(`${k}=y`, objectId);
  }

  /** @clear[=filter]: this object's restrictions whose text contains the filter. */
  clear(objectId, filter = "") {
    const o = this.objects.get(objectId);
    if (!o) return;
    const f = filter.toLowerCase();
    for (const k of [...o.rules]) {
      if (f && !k.includes(f)) continue;
      o.rules.delete(k);
      this.changed(`${k}=y`, objectId, true);
    }
    if (!o.rules.size) this.objects.delete(objectId);
    this.notify(`clear${f ? ":" + f : ""}`);
    this.flush();
  }

  /** Lift everything an object set (it's gone). */
  release(objectId) {
    const o = this.objects.get(objectId);
    if (!o) return;
    this.objects.delete(objectId);
    for (const k of o.rules) this.notify(`${k}=y`);
    this.flush();
  }

  changed(what, objectId, batch = false) {
    this.cache = null;
    if (!what.startsWith("notify")) this.notify(what);
    if (!batch) this.flush();
    void objectId;
  }

  flush() {
    this.cache = null;
    this.camState = null;
    this.agent.emit("rlv-changed", this);
  }

  /** Right after a restriction arrives: stop doing what it forbids. */
  applySideEffects(behav, option) {
    const a = this.agent;
    if (behav === "fly" && a.flying) a.setFlying(false, { force: true });
    if ((behav === "alwaysrun" || behav === "temprun") && (a.alwaysRun || a.running)) {
      a.alwaysRun = false;
      a.running = false;
      a.sendWalkRun();
    }
  }

  // =========================================================================
  // Restriction queries
  // =========================================================================
  /** Every rule of every object, as [objectId, key]. */
  *rules() {
    for (const [id, o] of this.objects) for (const k of o.rules) yield [id, k];
  }

  index() {
    if (this.cache) return this.cache;
    const by = new Map(); // key -> Set(objectId)
    for (const [id, k] of this.rules()) {
      let s = by.get(k);
      if (!s) by.set(k, (s = new Set()));
      s.add(id);
    }
    return (this.cache = by);
  }

  /** Is the behaviour set (without option) by any object? */
  has(behav) {
    return this.index().has(behav);
  }

  /** Objects that set behav (without option). */
  holders(behav) {
    return this.index().get(behav) || new Set();
  }

  /** The options given for a behaviour, e.g. the channels of @redirchat. */
  options(behav) {
    const out = [];
    const p = behav + ":";
    for (const k of this.index().keys()) if (k.startsWith(p)) out.push(k.slice(p.length));
    return out;
  }

  hasOption(behav, option) {
    return this.index().has(`${behav}:${String(option).toLowerCase()}`);
  }

  /**
   * Is `behav` restricted for `target` (an avatar, object, channel…)? True when
   * some object set it and no exception lets the target through. With
   * behav_sec only exceptions from the object that set behav_sec count;
   * @permissive=n makes every restriction secure.
   */
  restricted(behav, target = "") {
    const plain = this.holders(behav);
    const sec = this.holders(`${behav}_sec`);
    if (!plain.size && !sec.size) return false;
    const ex = target !== "" ? this.index().get(`${behav}:${String(target).toLowerCase()}`) : null;
    const permissive = !this.has("permissive");
    if (sec.size) {
      // a secure restriction: only its own object's exceptions count
      for (const id of sec) if (!ex?.has(id)) return true;
    }
    if (plain.size) {
      if (!ex?.size) return true;
      if (!permissive) for (const id of plain) if (!ex.has(id)) return true;
    }
    return false;
  }

  /** Smallest / largest value given for a numeric behaviour (camdistmax:4 …). */
  minValue(behav, dflt = Infinity) {
    let v = dflt;
    for (const o of this.options(behav)) if (Number.isFinite(Number(o))) v = Math.min(v, Number(o));
    return v;
  }
  maxValue(behav, dflt = -Infinity) {
    let v = dflt;
    for (const o of this.options(behav)) if (Number.isFinite(Number(o))) v = Math.max(v, Number(o));
    return v;
  }

  // ---- chat -----------------------------------------------------------------
  /**
   * What actually goes out for something typed in nearby chat:
   * [{ text, channel, type }] (empty when it is all blocked).
   */
  filterOutgoingChat(text, channel = 0, type = 1) {
    const emote = /^\/me[ ']/i.test(text);
    if (channel !== 0) {
      if (this.restricted("sendchannel", channel) || this.hasOption("sendchannel_except", channel)) {
        this.blocked(`You can't chat on channel ${channel} at the moment.`);
        return [];
      }
      return [{ text, channel, type }];
    }
    // redirected chat: goes to the channels instead of out loud
    const redir = this.options(emote ? "rediremote" : "redirchat").map(Number).filter((c) => Number.isFinite(c) && c !== 0);
    if (redir.length) return redir.map((c) => ({ text, channel: c, type: 1 }));
    if (this.has("sendchat")) {
      if (!emote) {
        // only short "/"-commands (gestures) survive, as the RLV spec says
        if (!text.startsWith("/") || /[()"-*=_^]/.test(text)) {
          this.blocked("You can't speak in nearby chat at the moment.");
          return [];
        }
        text = text.slice(0, 15);
      } else {
        // emotes: no quoted speech, and short unless @emote lets them be long
        if (/[()"\-*=_^]/.test(text.slice(3))) {
          this.blocked("That emote can't be sent at the moment.");
          return [];
        }
        const dot = text.indexOf(".", 3);
        if (dot >= 0) text = text.slice(0, dot);
        if (!this.has("emote")) text = text.slice(0, 30);
      }
    }
    if (type === 2 && this.has("chatshout")) type = 1;
    if (type === 1 && this.has("chatnormal")) type = 0;
    if (type === 0 && this.has("chatwhisper")) type = 1;
    return [{ text, channel: 0, type }];
  }

  /** Incoming nearby chat, as shown: names hidden, speech hidden, location censored. Mutates msg. */
  filterIncomingChat(msg) {
    const fromAvatar = msg.sourceType === 1 && msg.sourceId !== this.agent.agentId;
    const emote = /^\/me[ ']/i.test(msg.text);
    if (fromAvatar) {
      const blockedChat = !emote && (this.restricted("recvchat", msg.sourceId) || this.hasOption("recvchatfrom", msg.sourceId));
      const blockedEmote = emote && (this.restricted("recvemote", msg.sourceId) || this.hasOption("recvemotefrom", msg.sourceId));
      if (blockedChat) msg.text = "...";
      if (blockedEmote) msg.text = "/me ...";
      if (this.hideNames(msg.sourceId)) msg.from = anonymName(msg.sourceId);
    }
    msg.text = this.censor(msg.text);
    if (msg.sourceType === 2) msg.from = this.censor(msg.from);
    return msg;
  }

  /** Names of nearby avatars (@shownames) and places (@showloc) taken out of a text. */
  censor(text) {
    if (!text) return text;
    let out = text;
    if (this.has("shownames") || this.has("shownames_sec")) {
      for (const [id, name] of this.agent.names || []) {
        if (!name || id === this.agent.agentId || !this.hideNames(id)) continue;
        out = replaceAllCI(out, name, anonymName(id));
        const legacy = name.includes(" ") ? null : `${name} Resident`;
        if (legacy) out = replaceAllCI(out, legacy, anonymName(id));
      }
    }
    if (this.has("showloc")) {
      for (const r of this.agent.regions?.values() || []) if (r.name) out = replaceAllCI(out, r.name, "(Region hidden)");
      const p = this.agent.parcel?.name;
      if (p) out = replaceAllCI(out, p, "(Parcel hidden)");
    }
    return out;
  }

  // ---- IM -------------------------------------------------------------------
  canSendIM(toId, groupName = "") {
    if (this.restricted("sendim", toId) || this.hasOption("sendimto", toId)) return false;
    if (groupName && (this.restricted("sendim", groupName) || this.hasOption("sendimto", groupName))) return false;
    return true;
  }
  canStartIM(toId) {
    return !(this.restricted("startim", toId) || this.hasOption("startimto", toId));
  }
  canReceiveIM(fromId, groupName = "") {
    if (this.restricted("recvim", fromId) || this.hasOption("recvimfrom", fromId)) return false;
    if (groupName && (this.restricted("recvim", groupName) || this.hasOption("recvimfrom", groupName))) return false;
    return true;
  }

  // ---- teleport -------------------------------------------------------------
  /** kind: "landmark" | "location" | "local" | "lure" | "home" | "force". */
  canTeleport(kind, fromId = "") {
    if (kind === "force") return true;
    if (this.agent.sitting && this.has("unsit")) return false; // a teleport would stand you up
    if (kind === "landmark" || kind === "home") return !this.has("tplm");
    if (kind === "location") return !this.has("tploc");
    if (kind === "local") return !this.has("tplocal") && !this.has("tploc");
    if (kind === "lure") return !this.restricted("tplure", fromId);
    return true;
  }
  canRequestTeleport(toId) {
    return !this.restricted("tprequest", toId);
  }
  autoAcceptLure(fromId) {
    return this.has("accepttp") || this.hasOption("accepttp", fromId);
  }
  autoAcceptTeleportRequest(fromId) {
    return this.has("accepttprequest") || this.hasOption("accepttprequest", fromId);
  }

  // ---- movement -------------------------------------------------------------
  canFly() {
    return !this.has("fly");
  }
  canRun() {
    return !this.has("temprun");
  }
  canAlwaysRun() {
    return !this.has("alwaysrun");
  }
  canJump() {
    return !this.has("jump");
  }
  canStand() {
    return !this.has("unsit");
  }
  canSitGround() {
    return !this.has("sit") && !this.has("interact");
  }
  /** Sit on an object `distance` metres away. */
  canSit(distance = 0) {
    if (this.has("sit") || this.has("interact")) return false;
    if (this.agent.sitting && this.has("unsit")) return false;
    if (this.has("sittp") || this.options("sittp").length) {
      const limit = this.options("sittp").length ? this.minValue("sittp", SITTP_DEFAULT) : SITTP_DEFAULT;
      if (distance > limit) return false;
    }
    return true;
  }

  // ---- touch, edit, rez -----------------------------------------------------
  /**
   * info: { objectId (root), avatarId (wearer, for attachments), hud, attachment, self, distance }
   */
  canTouch(info) {
    const { objectId, avatarId, hud, attachment, self, distance = 0 } = info;
    // @touchme: the object that says so may always be touched
    if (this.holders("touchme").has(objectId)) return true;
    if (this.has("touchall") || this.has("interact")) return false;
    if (this.hasOption("touchthis", objectId)) return false;
    if (hud) return !this.restricted("touchhud", objectId);
    if (attachment) {
      if (this.has("touchattach")) return false;
      if (self && this.has("touchattachself")) return false;
      if (!self && this.restricted("touchattachother", avatarId)) return false;
    } else if (this.restricted("touchworld", objectId)) return false;
    if (!hud && !(attachment && self)) {
      const far = this.has("fartouch") || this.has("touchfar") || this.options("fartouch").length || this.options("touchfar").length;
      if (far) {
        const limit = Math.min(this.minValue("fartouch", FARTOUCH_DEFAULT), this.minValue("touchfar", FARTOUCH_DEFAULT));
        if (distance > limit) return false;
      }
    }
    return true;
  }

  canEdit(info) {
    const { objectId, attachment } = info;
    if (this.has("interact")) return false;
    if (this.hasOption("editobj", objectId)) return false;
    if (this.restricted("edit", objectId)) return false;
    if (attachment ? this.has("editattach") : this.has("editworld")) return false;
    return true;
  }

  canRez() {
    return !this.has("rez") && !this.has("interact");
  }

  // ---- inventory windows ----------------------------------------------------
  canShowInventory() {
    return !this.has("showinv");
  }
  canViewNotecard() {
    return !this.has("viewnote");
  }
  canViewScript() {
    return !this.has("viewscript");
  }
  canViewTexture() {
    return !this.has("viewtexture");
  }

  // ---- names, hover text, location, maps ------------------------------------
  hideNames(avatarId = "") {
    return this.restricted("shownames", avatarId) || this.has("shownames_sec");
  }
  hideNameTags(avatarId = "") {
    return this.hideNames(avatarId) || this.restricted("shownametags", avatarId);
  }
  hideNearby() {
    return this.has("shownearby") || this.has("shownames") || this.has("shownames_sec");
  }
  /** Floating text of an object (root uuid), in the world or on a HUD. */
  canSeeHoverText(objectId, hud) {
    if (this.has("showhovertextall")) return false;
    if (hud ? this.has("showhovertexthud") : this.has("showhovertextworld")) return false;
    return !this.hasOption("showhovertext", objectId);
  }
  hideLocation() {
    return this.has("showloc");
  }
  canSeeWorldMap() {
    return !this.has("showworldmap");
  }
  canSeeMinimap() {
    return !this.has("showminimap");
  }

  // ---- camera ---------------------------------------------------------------
  /**
   * Camera limits for the renderer: { maxDist, minDist, avDist, unlock,
   * vision: { min, max, alphaMin, alphaMax, color } | null, texture: uuid | null | false }.
   */
  camera() {
    if (this.camState) return this.camState;
    const maxDist = Math.min(this.minValue("camdistmax"), this.minValue("setcam_avdistmax"));
    const minDist = Math.max(this.maxValue("camdistmin", 0), this.maxValue("setcam_avdistmin", 0));
    const avDist = Math.min(this.minValue("camavdist"), this.minValue("setcam_origindistmax"));
    const unlock = this.has("camunlock") || this.has("setcam_unlock");
    const vmin = this.minValue("camdrawmin");
    const vmax = this.minValue("camdrawmax");
    let vision = null;
    if (Number.isFinite(vmin) || Number.isFinite(vmax)) {
      const color = this.options("camdrawcolor")[0];
      const c = color ? color.split(/[;/]/).map(Number) : [0, 0, 0];
      vision = {
        min: Number.isFinite(vmin) ? Math.max(0.4, vmin) : Math.max(0.4, vmax),
        max: Number.isFinite(vmax) ? Math.max(0.4, vmax) : Math.max(0.4, vmin) * 2,
        alphaMin: clamp01(this.maxValue("camdrawalphamin", 0)),
        alphaMax: clamp01(this.options("camdrawalphamax").length ? this.maxValue("camdrawalphamax") : 1),
        color: c.length === 3 && c.every(Number.isFinite) ? c : [0, 0, 0],
      };
    }
    let texture = false;
    if (this.has("camtextures") || this.has("setcam_textures") || this.options("camtextures").length || this.options("setcam_textures").length) {
      texture = this.options("camtextures").concat(this.options("setcam_textures")).find((o) => UUID_RE.test(o)) || null;
    }
    const fovMin = this.maxValue("setcam_fovmin", 0), fovMax = this.minValue("setcam_fovmax");
    return (this.camState = { maxDist, minDist, avDist, unlock, vision, texture, fovMin, fovMax });
  }

  // ---- outfit ---------------------------------------------------------------
  /** Is this object (root prim uuid of one of our attachments) locked on? */
  objectLocked(objectId, point) {
    if (this.holders("detach").has(objectId)) return true;
    if (point && (this.hasOption("detach", RLV_POINTS.get(point)) || this.hasOption("remattach", RLV_POINTS.get(point)))) return true;
    if (this.has("remattach")) return true;
    return false;
  }

  /** May something be attached to `point` (0 = the item's default)? `replacing`: what is there would come off. */
  canAttachTo(point, { replacing = [] } = {}) {
    if (this.has("addattach")) return false;
    const name = RLV_POINTS.get(point);
    if (point && name && (this.hasOption("addattach", name) || this.hasOption("detach", name))) return false;
    for (const r of replacing) if (!this.canDetachAttachment(r)) return false;
    return true;
  }


  /** An attachment ({ objectId, point, itemId }) may come off? */
  canDetachAttachment(att) {
    if (this.objectLocked(att.objectId, att.point)) return false;
    if (att.itemId && this.folderLocked(att.itemId, "detach")) return false;
    return this.sharedAllowed(att.itemId, "unwear");
  }

  canWearLayer(type) {
    if (this.has("addoutfit")) return false;
    const n = WEARABLE_NAME.get(type);
    return !(n && this.hasOption("addoutfit", n));
  }

  canRemoveLayer(type) {
    if (BODYPARTS.has(type)) return false;
    if (this.has("remoutfit")) return false;
    const n = WEARABLE_NAME.get(type);
    return !(n && this.hasOption("remoutfit", n));
  }

  /** @unsharedwear and friends: may items outside (or inside) #RLV be worn / taken off? */
  sharedAllowed(itemId, what) {
    if (!itemId) return true;
    const shared = this.isShared(itemId);
    if (what === "wear") return shared ? !this.has("sharedwear") : !this.has("unsharedwear");
    return shared ? !this.has("sharedunwear") : !this.has("unsharedunwear");
  }

  /** Does @defaultwear stop "Wear" (replacing what's on the point) for objects? */
  defaultWearBlocked() {
    return this.has("defaultwear");
  }

  /** @attachthis / @detachthis (=n) locks: the item's folder can't be worn / taken off. */
  folderLocked(itemId, what) {
    const inv = this.agent.inventory;
    const it = inv?.items.get(itemId);
    if (!it) return false;
    const folder = it.parent;
    const behav = what === "detach" ? "detachthis" : "attachthis";
    const all = what === "detach" ? "detachallthis" : "attachallthis";
    for (const [objectId, k] of this.rules()) {
      const [b, opt] = splitKey(k);
      if (b !== behav && b !== all) continue;
      let locked = [];
      if (opt) {
        const f = this.resolveShared(opt);
        if (f) locked = [f.id];
        else {
          // @detachthis:<point or layer>: the folders of what is worn there
          locked = this.foldersOfWorn(opt);
        }
      } else {
        const own = this.itemOfObject(objectId);
        if (own) locked = [inv.items.get(own)?.parent].filter(Boolean);
      }
      for (const f of locked) {
        if (f === folder) return true;
        if (b === all && inv.isUnder(folder, f)) return true;
      }
    }
    return false;
  }

  /** Can this item (inventory item) be worn now (at `point` for objects)? */
  canWear(it, point = 0, add = true) {
    if (!this.sharedAllowed(it.id, "wear")) return false;
    if (this.folderLocked(it.id, "attach")) return false;
    if (it.type === 6) {
      const p = point || pointFromName(it.name) || 0;
      const replacing = add ? [] : this.attachmentsAt(p);
      if (!add && !p && this.defaultWearBlocked()) return false;
      return this.canAttachTo(p, { replacing });
    }
    const type = it.flags & 0xff;
    if (!this.canWearLayer(type)) return false;
    if (BODYPARTS.has(type) && this.hasOption("remoutfit", WEARABLE_NAME.get(type))) return false; // replacing a body part removes the old one
    return true;
  }

  canTakeOff(it) {
    if (!this.sharedAllowed(it.id, "unwear")) return false;
    if (this.folderLocked(it.id, "detach")) return false;
    if (it.type === 6) {
      for (const a of this.attachments()) if (a.itemId === it.id && !this.canDetachAttachment(a)) return false;
      return true;
    }
    return this.canRemoveLayer(it.flags & 0xff);
  }

  // =========================================================================
  // What's worn
  // =========================================================================
  /** Our attachments: [{ objectId, localId, point, itemId, name }]. */
  attachments() {
    const out = [];
    const a = this.agent;
    const r = a.region;
    if (!r || a.selfLocalId === undefined) return out;
    for (const o of r.objects.values()) {
      if (o.parentId !== a.selfLocalId) continue;
      out.push({ objectId: o.fullId, localId: o.localId, point: attachmentPointFromState(o.state || 0), itemId: o.nameValues?.AttachItemID || null, region: r });
    }
    return out;
  }

  attachmentsAt(point) {
    return point ? this.attachments().filter((a) => a.point === point) : [];
  }

  /** Worn clothing / body parts: Map(type -> [item]). */
  wornLayers() {
    const inv = this.agent.inventory;
    const out = new Map();
    if (!inv?.cof) return out;
    for (const id of inv.kids(inv.cof).items) {
      const l = inv.items.get(id);
      const t = l && inv.items.get(l.assetId);
      if (!t || (t.type !== 5 && t.type !== 13)) continue;
      const type = t.flags & 0xff;
      if (!out.has(type)) out.set(type, []);
      out.get(type).push(t);
    }
    return out;
  }

  itemOfObject(objectId) {
    for (const a of this.attachments()) if (a.objectId === objectId) return a.itemId;
    return null;
  }

  foldersOfWorn(what) {
    const inv = this.agent.inventory;
    const out = [];
    const p = attachPointByName(what);
    if (p !== null) for (const a of this.attachmentsAt(p)) if (a.itemId && inv.items.get(a.itemId)) out.push(inv.items.get(a.itemId).parent);
    const t = WEARABLE_BY_NAME.get(String(what).toLowerCase());
    if (t !== undefined) for (const it of this.wornLayers().get(t) || []) out.push(it.parent);
    return out;
  }

  // =========================================================================
  // The shared folder (#RLV)
  // =========================================================================
  sharedRoot() {
    const inv = this.agent.inventory;
    if (!inv?.root) return null;
    for (const id of inv.kids(inv.root).folders) {
      const f = inv.folders.get(id);
      if (f && f.name === SHARED_ROOT) return f;
    }
    return null;
  }

  isShared(itemId) {
    const inv = this.agent.inventory;
    const root = this.sharedRoot();
    const it = inv?.items.get(itemId);
    if (!root || !it) return false;
    return it.parent === root.id || inv.isUnder(it.parent, root.id);
  }

  async loadShared() {
    const root = this.sharedRoot();
    if (root) await this.agent.inventory.fetchTree(root.id, 400);
    return root;
  }

  sharedChildren(folderId, { hidden = false } = {}) {
    const inv = this.agent.inventory;
    const out = [];
    for (const id of inv.kids(folderId).folders) {
      const f = inv.folders.get(id);
      if (!f) continue;
      if (!hidden && f.name.startsWith(".")) continue;
      out.push(f);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** A folder of #RLV from a path like "Outfits/Red dress" (case-insensitive). */
  resolveShared(path) {
    const root = this.sharedRoot();
    if (!root) return null;
    let cur = root;
    const parts = String(path || "").split("/").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const want = part.toLowerCase();
      const kids = this.sharedChildren(cur.id, { hidden: true });
      // exact name first, then the name without its "+" / "." prefix
      const next = kids.find((f) => f.name.toLowerCase() === want) || kids.find((f) => f.name.replace(/^[+~.]/, "").toLowerCase() === want);
      if (!next) return null;
      cur = next;
    }
    return cur;
  }

  sharedPath(folderId) {
    const inv = this.agent.inventory;
    const root = this.sharedRoot();
    const parts = [];
    let cur = inv.folders.get(folderId);
    while (cur && root && cur.id !== root.id) {
      parts.unshift(cur.name);
      cur = inv.folders.get(cur.parent);
    }
    return cur ? parts.join("/") : null;
  }

  /** Wearable items of a folder (links resolved), optionally with its subfolders. */
  folderItems(folderId, recursive) {
    const inv = this.agent.inventory;
    const out = [];
    const walk = (fid, depth) => {
      for (const i of inv.kids(fid).items) {
        const it = inv.resolve(inv.items.get(i) || {});
        if (it && [5, 6, 13].includes(it.type)) out.push({ it, folder: fid });
      }
      if (recursive && depth < 32) for (const f of this.sharedChildren(fid)) walk(f.id, depth + 1);
    };
    walk(folderId, 0);
    return out;
  }

  /** How much of a folder is worn: 0 nothing wearable, 1 none, 2 some, 3 all. */
  wornState(items) {
    if (!items.length) return 0;
    const inv = this.agent.inventory;
    const n = items.filter(({ it }) => inv.isWorn(it)).length;
    return n === 0 ? 1 : n === items.length ? 3 : 2;
  }

  // =========================================================================
  // Answers (=<channel>)
  // =========================================================================
  query(objectId, behav, option) {
    const a = this.agent;
    switch (behav) {
      case "version":
      case "versionnew":
        return `RestrainedLove viewer v${RLV_VERSION} (${a.viewerName || "Jitteron Multiviewer"})`;
      case "versionnum":
        return RLV_VERSION_NUM;
      case "versionnumbl":
        return RLV_VERSION_NUM;
      case "getblacklist":
        return "";
      case "getstatus":
      case "getstatusall": {
        const [filter = "", sep = "/"] = option.split(";");
        const out = [];
        for (const [id, k] of this.rules()) {
          if (behav === "getstatus" && id !== objectId) continue;
          if (filter && !k.includes(filter.toLowerCase())) continue;
          out.push(k);
        }
        return out.length ? sep + out.join(sep) : "";
      }
      case "getsitid":
        return a.sitTarget || NULL;
      case "getgroup":
        return a.activeGroup?.name || "none";
      case "getoutfit": {
        const worn = this.wornLayers();
        if (option) {
          const t = WEARABLE_BY_NAME.get(option.toLowerCase());
          return t === undefined ? "" : worn.has(t) ? "1" : "0";
        }
        return RLV_WEARABLES.map(([, t]) => (worn.has(t) ? "1" : "0")).join("");
      }
      case "getattach": {
        const pts = new Set(this.attachments().map((x) => x.point));
        if (option) {
          const p = attachPointByName(option);
          return p === null ? "" : pts.has(p) ? "1" : "0";
        }
        let s = "";
        for (let i = 0; i <= MAX_POINT; i++) s += pts.has(i) ? "1" : "0";
        return s;
      }
      case "getinv":
        return this.loadShared().then(() => {
          const f = this.resolveShared(option);
          return f ? this.sharedChildren(f.id).map((c) => c.name).join(",") : "";
        });
      case "getinvworn":
        return this.loadShared().then(() => {
          const f = this.resolveShared(option);
          if (!f) return "";
          const state = (fid) => `${this.wornState(this.folderItems(fid, false))}${this.wornState(this.folderItems(fid, true).filter((x) => x.folder !== fid))}`;
          return [`|${state(f.id)}`, ...this.sharedChildren(f.id).map((c) => `${c.name}|${state(c.id)}`)].join(",");
        });
      case "findfolder":
      case "findfolders":
        return this.loadShared().then(() => {
          const root = this.sharedRoot();
          if (!root) return "";
          const [terms, sep = ","] = option.split(";");
          const parts = terms.split("&&").map((s) => s.trim().toLowerCase()).filter(Boolean);
          const found = [];
          const walk = (fid, depth) => {
            for (const f of this.sharedChildren(fid)) {
              if (f.name.startsWith("~")) continue;
              if (parts.length && parts.every((p) => f.name.toLowerCase().includes(p))) found.push(this.sharedPath(f.id));
              if (depth < 32) walk(f.id, depth + 1);
            }
          };
          walk(root.id, 0);
          return behav === "findfolder" ? found[0] || "" : found.join(sep);
        });
      case "getpath":
      case "getpathnew":
        return this.loadShared().then(() => {
          const folders = this.pathFolders(objectId, option);
          const paths = [...new Set(folders.map((f) => this.sharedPath(f)).filter((p) => p !== null))];
          return behav === "getpath" ? paths[0] || "" : paths.join(",");
        });
      case "getcam_avdistmax":
        return fmtNum(this.camera().maxDist);
      case "getcam_avdistmin":
        return fmtNum(this.camera().minDist);
      case "getcam_fovmin":
        return fmtNum(this.camera().fovMin);
      case "getcam_fovmax":
        return fmtNum(this.camera().fovMax);
      case "getcam_textures":
        return this.camera().texture || "";
      default:
        if (behav.startsWith("getdebug_")) return this.getDebug(behav.slice(9));
        if (behav.startsWith("getenv_")) return String(this.hooks.getEnv?.(behav.slice(7)) ?? "");
        this.log(`unknown query @${behav}`);
        return undefined;
    }
  }

  /** Folders for @getpath: the issuing object's, or what is worn on a point / layer / object uuid. */
  pathFolders(objectId, option) {
    const inv = this.agent.inventory;
    const itemFolder = (id) => inv.items.get(id)?.parent;
    if (!option) return [itemFolder(this.itemOfObject(objectId))].filter(Boolean);
    if (UUID_RE.test(option)) return [itemFolder(this.itemOfObject(option.toLowerCase()))].filter(Boolean);
    return this.foldersOfWorn(option);
  }

  getDebug(name) {
    const v = {
      avatarsex: String(this.agent.sex ?? 0),
      renderresolutiondivisor: "1",
      restrainedloveforbidgivetorlv: "0",
      restrainedlovenosetenv: "0",
      windlightuseatmosshaders: "1",
    }[name.toLowerCase()];
    return v ?? (this.debug?.[name.toLowerCase()] || "");
  }

  // =========================================================================
  // Actions (=force)
  // =========================================================================
  force(objectId, behav, option) {
    const a = this.agent;
    const inv = a.inventory;
    switch (behav) {
      case "sit":
        if (UUID_RE.test(option)) {
          if (a.sitting && this.has("unsit")) return;
          a.sit(option.toLowerCase(), [0, 0, 0], { force: true });
        }
        return;
      case "unsit":
        if (this.has("unsit")) return;
        a.stand({ force: true });
        return;
      case "sitground":
        a.sitOnGround({ force: true });
        return;
      case "tpto":
        return this.forceTeleport(option);
      case "setrot": {
        const ang = Number(option);
        if (Number.isFinite(ang)) {
          a.bodyYaw = Math.atan2(Math.cos(ang), Math.sin(ang)); // 0 = north, clockwise
          a.sendAgentUpdate(true);
        }
        return;
      }
      case "adjustheight":
        return; // hover height: nothing to adjust with server-side baking
      case "setgroup": {
        const g = (a.groups || []).find((x) => x.id === option.toLowerCase() || x.name.toLowerCase() === option.toLowerCase());
        if (option.toLowerCase() === "none") a.activateGroup(NULL);
        else if (g) a.activateGroup(g.id);
        return;
      }
      case "detachme": {
        // the object asks to come off: allowed even when it locked itself
        const att = this.attachments().find((x) => x.objectId === objectId);
        if (att) a.detachObject(att.region, { localId: att.localId }, { force: true });
        return;
      }
      case "remattach":
      case "detach":
        if (!option) {
          for (const att of this.attachments()) if (this.canDetachAttachment(att)) a.detachObject(att.region, { localId: att.localId });
          return;
        }
        if (UUID_RE.test(option)) {
          const att = this.attachments().find((x) => x.objectId === option.toLowerCase());
          if (att && this.canDetachAttachment(att)) a.detachObject(att.region, { localId: att.localId });
          return;
        }
        if (attachPointByName(option) !== null) {
          for (const att of this.attachmentsAt(attachPointByName(option))) if (this.canDetachAttachment(att)) a.detachObject(att.region, { localId: att.localId });
          return;
        }
        if (behav === "detach") return this.forceFolder(option, { wear: false, recursive: false });
        return;
      case "remoutfit": {
        const worn = this.wornLayers();
        const types = option ? [WEARABLE_BY_NAME.get(option.toLowerCase())].filter((t) => t !== undefined) : [...worn.keys()];
        const off = [];
        for (const t of types) if (this.canRemoveLayer(t)) for (const it of worn.get(t) || []) if (this.canTakeOff(it)) off.push(it);
        if (off.length) inv.takeOff(off, { force: true }).catch((e) => this.log(e.message));
        return;
      }
      case "attach":
      case "attachover":
      case "attachoverorreplace":
        return this.forceFolder(option, { wear: true, recursive: false, add: behav === "attachover" });
      case "attachall":
      case "attachallover":
      case "attachalloverorreplace":
        return this.forceFolder(option, { wear: true, recursive: true, add: behav === "attachallover" });
      case "detachall":
        return this.forceFolder(option, { wear: false, recursive: true });
      case "attachthis":
      case "attachthisover":
      case "attachallthis":
      case "attachallthisover":
      case "detachthis":
      case "detachallthis": {
        const wear = behav.startsWith("attach");
        const recursive = behav.includes("all");
        const add = behav.endsWith("over");
        const folders = this.pathFolders(objectId, option);
        for (const f of new Set(folders)) this.forceFolder(this.sharedPath(f), { wear, recursive, add });
        return;
      }
      default:
        if (behav.startsWith("setenv_")) return a.emit("rlv-setenv", behav.slice(7), option);
        if (behav.startsWith("setdebug_")) {
          (this.debug ??= {})[behav.slice(9).toLowerCase()] = option;
          return;
        }
        if (behav.startsWith("setcam_")) return a.emit("rlv-setcam", behav.slice(7), option);
        this.log(`unknown action @${behav}=force`);
    }
  }

  /** @tpto:x/y/z[;lookat]=force (global metres) or @tpto:region/x/y/z=force. */
  forceTeleport(option) {
    const a = this.agent;
    const [where] = option.split(";");
    const parts = where.split("/");
    if (parts.length === 4) {
      const [region, x, y, z] = parts;
      a.teleportTo(region, Number(x), Number(y), Number(z), { kind: "force" }).catch((e) => this.log(e.message));
      return;
    }
    const [gx, gy, gz] = parts.map(Number);
    if (![gx, gy, gz].every(Number.isFinite)) return;
    a.teleportToGlobal(gx, gy, gz, { kind: "force" });
  }

  /** Wear or take off a #RLV folder (and its subfolders). */
  async forceFolder(path, { wear, recursive, add = false }) {
    const inv = this.agent.inventory;
    await this.loadShared();
    const f = this.resolveShared(path);
    if (!f) return;
    const entries = this.folderItems(f.id, recursive);
    if (wear) {
      for (const { it, folder } of entries) {
        const fname = inv.folders.get(folder)?.name || "";
        const plus = fname.startsWith("+") || add;
        if (it.type === 6) {
          const point = pointFromName(it.name) ?? pointFromName(fname) ?? 0;
          if (this.canWear(it, point, plus)) inv.attach(it, point, plus, { force: true });
        } else if (this.canWear(it)) await inv.wear([it], { replace: !plus, force: true });
      }
    } else {
      const off = entries.map((e) => e.it).filter((it) => inv.isWorn(it) && this.canTakeOff(it));
      if (off.length) await inv.takeOff(off, { force: true });
    }
  }

  // =========================================================================
  // Notifications (@notify:channel[;filter]=add)
  // =========================================================================
  notify(text) {
    for (const [, k] of [...this.rules()]) {
      const [b, opt] = splitKey(k);
      if (b !== "notify" || !opt) continue;
      const [ch, filter = ""] = opt.split(";");
      const channel = Number(ch);
      if (!Number.isFinite(channel) || channel === 0) continue;
      if (filter && !text.includes(filter.toLowerCase())) continue;
      this.reply(channel, `/${text}`);
    }
  }

  /** Something was worn, attached, sat on… (RLV 2's "legally" notifications). */
  event(what) {
    this.notify(what);
  }

  /** After an inventory change: clothing layers put on or taken off ("/worn legally pants"). */
  trackOutfit() {
    const now = new Set(this.wornLayers().keys());
    const before = this.wornTypes;
    this.wornTypes = now;
    if (!before) return; // the first look is what we logged in with
    for (const t of now) if (!before.has(t)) this.event(`worn legally ${WEARABLE_NAME.get(t)}`);
    for (const t of before) if (!now.has(t)) this.event(`unworn legally ${WEARABLE_NAME.get(t)}`);
  }

  // =========================================================================
  // Garbage collection: objects that are gone lose their restrictions
  // =========================================================================
  objectExists(id) {
    for (const r of this.agent.regions?.values() || []) if (r.getByUuid?.(id)) return true;
    return false;
  }

  collectGarbage() {
    if (this.agent.teleporting || this.agent.status !== "online") return;
    for (const [id, o] of [...this.objects]) {
      if (this.objectExists(id)) {
        o.missing = 0;
        continue;
      }
      // twice in a row (a minute): long enough for an attachment to come back after a crossing
      if (++o.missing >= 2) {
        this.log(`${o.name || id} is gone: its restrictions are lifted`);
        this.release(id);
      }
    }
  }

  /** For the restrictions list in Settings. */
  describe() {
    return [...this.objects].map(([id, o]) => ({ id, name: o.name, rules: [...o.rules].sort() }));
  }
}

function splitKey(k) {
  const i = k.indexOf(":");
  return i < 0 ? [k, ""] : [k.slice(0, i), k.slice(i + 1)];
}


function replaceAllCI(text, find, repl) {
  if (!find || find.length < 3) return text;
  return text.replace(new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), repl);
}

function clamp01(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

function fmtNum(v) {
  return Number.isFinite(v) ? String(v) : "";
}

