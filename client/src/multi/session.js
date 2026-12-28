// One account in the multi viewer: its Agent, chat and IM history, notices
// (script dialogs, offers), and reconnecting. Nothing here touches the DOM, so
// every logged-in account keeps working while another one is on screen.
import { Agent, IM } from "../session/agent.js";
import { permissionNames, PERMISSION_DEBIT } from "../session/script-permissions.js";
import { bytesToString } from "../net/codec.js";
import { normalizeLoginUri, sameName } from "./accounts.js";

/** An http(s) address: what a notice may open. */
export function isWebUrl(u) {
  try {
    return /^https?:$/.test(new URL(String(u)).protocol);
  } catch {
    return false;
  }
}

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_LINES = 500;
const RECONNECT_DELAYS = [15, 30, 60, 120, 300]; // seconds

class Emitter {
  constructor() {
    this.l = new Map();
  }
  on(ev, fn) {
    if (!this.l.has(ev)) this.l.set(ev, new Set());
    this.l.get(ev).add(fn);
    return () => this.l.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    for (const fn of this.l.get(ev) || []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(`listener ${ev}`, e);
      }
    }
  }
}

function clock() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function safeGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function safeSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {}
}

export class Session extends Emitter {
  /**
   * @param account  saved account (see accounts.js)
   * @param host     { settings, isOwnAccount(agentId), saveAccount(account) }
   */
  constructor(account, host) {
    super();
    this.account = account;
    this.host = host;
    this.agent = null;
    this.state = "offline"; // offline | connecting | online | input | error
    this.statusText = "";
    this.needs = null; // { kind: "password" | "mfa" | "tos", message } while login waits for the user
    this.pendingLogin = {};
    this.rendered = false; // the 3D view is attached to this session
    this.cameraLive = false; // …and drawing, so it moves the agent's camera
    this.balance = null;
    this.notices = []; // { id, title, text, actions, input?, time, kind, from? }
    this.unread = 0; // chat / IM lines and notices not seen yet
    this.tabs = new Map([["local", { label: "Nearby", lines: [], unread: 0 }]]);
    this.activeTab = "local";
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.reconnectAt = 0;
    this.wantOnline = false; // logged in by the user, so a dropped connection is retried
    this.stalled = 0; // online, but the simulator has not answered for this many ms (0: it answers)
  }

  get id() {
    return this.account.id;
  }

  get label() {
    return this.agent?.fullName || this.account.username || "New account";
  }

  get online() {
    return this.state === "online";
  }

  setStatus(state, text = "") {
    this.state = state;
    this.statusText = text;
    this.emit("change", "status");
  }

  // -------------------------------------------------------------------------
  // Login / logout
  // -------------------------------------------------------------------------
  async login({ password, mfaToken, agreeToTos } = {}) {
    if (this.state === "connecting" || this.state === "online") return;
    this.cancelReconnect();
    const acc = this.account;
    const passwd = password || acc.passHash;
    if (!acc.username) return this.setStatus("error", "No username");
    if (!passwd) {
      this.needs = { kind: "password", message: "Enter the password to log in." };
      return this.setStatus("input", "Password needed");
    }
    this.wantOnline = true;
    this.needs = null;
    let start = acc.start;
    if (start === "region") start = acc.startRegion.trim() || "last";
    const custom = acc.grid === "custom";
    const req = {
      username: acc.username,
      password: passwd,
      start,
      grid: custom ? undefined : acc.grid,
      loginUri: custom ? normalizeLoginUri(acc.loginUri) : undefined,
      mfaToken: mfaToken || undefined,
      mfaHash: safeGet(this.mfaKey()) || undefined,
      agreeToTos: agreeToTos || this.pendingLogin.agreeToTos,
      readCritical: this.pendingLogin.readCritical,
    };
    this.setStatus("connecting", "Logging in…");
    const agent = new Agent();
    agent.drawDistance = this.host.settings.botDrawDistance;
    agent.hoverHeight = acc.hoverHeight ?? null;
    agent.rlvEnabled = !!acc.rlv; // RLV for this account, from this login
    agent.on("status", (s) => this.state === "connecting" && this.setStatus("connecting", s));
    let data;
    try {
      data = await agent.signIn(req);
    } catch (err) {
      return this.loginFailed(err);
    }
    if (data.mfa_hash) safeSet(this.mfaKey(), data.mfa_hash);
    this.pendingLogin = {};
    this.reconnectAttempt = 0;
    this.agent = agent;
    this.tabs.get("local").lines.length = 0;
    this.wire(agent);
    agent.setLowBandwidth(!this.rendered);
    this.emit("agent", agent); // the 3D view attaches its listeners before the circuit opens
    agent.enterWorld();
    this.setStatus("online", "Arriving…");
    if (data.message) this.system(String(data.message));
  }

  loginFailed(err) {
    const l = err.login || {};
    if (l.reason === "mfa_challenge") {
      this.needs = { kind: "mfa", message: l.message || "Enter the code from your authenticator app." };
      return this.setStatus("input", "Authenticator code needed");
    }
    if (l.reason === "tos" || l.reason === "critical") {
      if (l.reason === "critical") this.pendingLogin.readCritical = true;
      this.needs = { kind: "tos", message: l.message || "Please accept the Terms of Service to continue." };
      return this.setStatus("input", "Terms of Service");
    }
    const message = l.message || err.message || "Login failed";
    // a wrong password won't get better by trying again
    if (l.reason === "key" || /password/i.test(message)) this.wantOnline = false;
    this.setStatus("error", message);
    this.scheduleReconnect();
  }

  mfaKey() {
    return `jitteron-mv.mfa.${String(this.account.username).toLowerCase().trim()}`;
  }

  async logout() {
    this.wantOnline = false;
    this.cancelReconnect();
    this.needs = null;
    if (this.agent?.status === "online") {
      this.setStatus("connecting", "Logging out…");
      await this.agent.logout();
    } else if (this.state !== "online") {
      this.setStatus("offline", "");
    }
  }

  scheduleReconnect() {
    if (!this.wantOnline || !this.account.autoReconnect) return;
    const delay = RECONNECT_DELAYS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectAt = Date.now() + delay * 1000;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAt = 0;
      this.login().catch((e) => console.error(e));
    }, delay * 1000);
    this.emit("change", "status");
  }

  cancelReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAt = 0;
  }

  // -------------------------------------------------------------------------
  // Agent events
  // -------------------------------------------------------------------------
  wire(a) {
    const change = (what) => () => this.emit("change", what);
    a.on("arrived", () => {
      if (this.state === "online") this.setStatus("online", "");
      this.headlessCamera();
      a.requestBalance();
      change("place")();
    });
    a.on("region-changed", change("place"));
    a.on("region-info", change("place"));
    a.on("caps", (r) => r === a.region && this.emit("change", "place"));
    a.on("avatar-appearance", (id) => id === a.agentId && this.emit("change", "place")); // its hover height
    a.on("self-moved", () => {
      this.headlessCamera();
      this.emit("change", "place");
    });
    a.on("coarse", change("people"));
    a.on("names", change("people"));
    a.on("friends", change("friends"));
    a.on("groups", change("groups"));
    a.on("active-group", change("groups"));
    a.on("balance", (b) => {
      this.balance = b;
      this.emit("change", "place");
    });
    // payments made and received ("You paid Bob L$10.", "Ann paid you L$5."): in nearby chat, as Firestorm does
    a.on("money", (m) => {
      if (m.description && (m.type || !m.success)) this.add("local", { cls: m.success ? "system money" : "system error", text: m.description });
    });
    a.on("parcel", change("place"));
    a.on("chat", (m) => {
      if (m.sourceType === 0 && !m.text) return;
      const cls = m.sourceType === 2 ? (m.chatType === 8 ? "object owner" : "object") : m.sourceType === 0 ? "system" : m.sourceId === a.agentId ? "self" : "";
      const verb = m.chatType === 0 ? " whispers" : m.chatType === 2 ? " shouts" : "";
      if (m.text.startsWith("/me ") || m.text.startsWith("/me'")) this.add("local", { cls, who: m.from, text: m.text.slice(3), emote: true });
      else this.add("local", { cls, who: m.from + verb, text: m.text });
    });
    a.on("im", (im) => this.onIM(im));
    a.on("im-typing", (id, on) => {
      const t = this.tabs.get(`im:${id}`);
      if (t) {
        t.typing = on;
        this.emit("change", "chat");
      }
    });
    a.on("lure", (im) => this.onLure(im));
    a.on("friendship-offer", (im) =>
      this.notice("Friendship offer", `${im.fromName}: ${im.text || "would like to be your friend"}`, [
        { label: "Accept", primary: true, fn: () => a.answerFriendship(im, true) },
        { label: "Decline", fn: () => a.answerFriendship(im, false) },
      ], { kind: "friendship", from: { avatar: im.fromId, name: im.fromName } }),
    );
    a.on("group-invite", (im) => {
      const fee = im.fee > 0 ? ` Joining costs L$${im.fee}.` : "";
      this.notice("Group invitation", `${im.text || "You are invited to join a group."}${fee}`, [
        { label: "Join", primary: true, fn: () => a.groupMgr.answerInvite(im, true) },
        { label: "Decline", fn: () => a.groupMgr.answerInvite(im, false) },
      ], { kind: "group-invite" });
    });
    a.on("group-notice", (n) => {
      if (n.requested) return; // a past notice asked for in the Groups window
      const group = a.groups.find((g) => g.id === n.groupId)?.name || "a group";
      const attached = n.hasAttachment && n.itemName ? `\n\nAttached: ${n.itemName}` : "";
      this.notice(`Group notice: ${n.subject || "(no subject)"}`, `From ${n.from} in ${group}\n\n${n.message}${attached}`, [{ label: "OK" }], { kind: "group-notice" });
    });
    a.on("inventory-offer", (im) => {
      const fromObject = im.dialog === IM.TASK_INVENTORY_OFFERED;
      const who = fromObject ? `${im.fromName} (object)` : im.fromName;
      if (this.account.acceptInventory && a.inventory) {
        a.inventory.answerOffer(im, true);
        return this.system(`Accepted from ${who}: ${im.text || "an item"}`);
      }
      this.notice(who, `offers you: ${im.text || "an item"}`, [
        { label: "Keep", primary: true, fn: () => a.inventory?.answerOffer(im, true) },
        { label: "Discard", fn: () => a.inventory?.answerOffer(im, false) },
      ], { kind: "inventory-offer", from: fromObject ? { name: im.fromName } : { avatar: im.fromId, name: im.fromName } });
    });
    a.on("script-dialog", (d) => {
      const title = `${d.objectName}${d.owner ? ` (${d.owner})` : ""}`;
      const from = { object: d.objectId, name: d.objectName, owner: d.owner, ...(d.ownerId ? { ownerId: d.ownerId } : {}), channel: d.channel };
      if (d.buttons[0] === "!!llTextBox!!") {
        return this.notice(title, d.message, [{ label: "Submit", primary: true, fn: (text) => a.replyDialog(d, 0, text || "") }, { label: "Ignore" }], { input: true, kind: "textbox", from });
      }
      const actions = d.buttons.map((label, i) => ({ label, fn: () => a.replyDialog(d, i, label) }));
      actions.push({ label: "Ignore", quiet: true });
      this.notice(title, d.message, actions, { kind: "dialog", from });
    });
    a.on("script-question", (q) => this.onScriptQuestion(q));
    // llMapDestination: the desktop viewer opens the map there; here the place is offered
    a.on("script-teleport", (t) => {
      const [x, y, z] = (t.position || [128, 128, 30]).map((v) => Math.round(Number(v) || 0));
      this.notice(t.objectName || "Object", `points at a place: ${t.regionName} (${x}, ${y}, ${z})`, [
        { label: "Teleport", primary: true, fn: () => a.teleportTo(t.regionName, x, y, z).catch((e) => this.system(`Teleport failed: ${e.message}`)) },
        { label: "Ignore" },
      ], { kind: "map", from: { name: t.objectName }, place: { region: t.regionName, position: [x, y, z] } });
    });
    // llLoadURL: any object can send one, so only web addresses get an Open button
    // (not javascript:, data:, file: or a protocol that starts a program)
    a.on("load-url", (u) =>
      this.notice(u.objectName, `${u.message}\n${u.url}`, isWebUrl(u.url) ? [{ label: "Open", primary: true, url: u.url }, { label: "Ignore" }] : [{ label: "OK" }], { kind: "url", from: { ...(u.objectId ? { object: u.objectId } : {}), name: u.objectName } }),
    );
    a.on("alert", (msg) => msg && this.notice("Notice", msg, [{ label: "OK" }], { kind: "alert" }));
    a.on("object-properties", (p) =>
      this.notice(p.name || "Object", `${p.description ? p.description + "\n" : ""}Owner: ${a.nameOf(p.owner)}${p.saleType ? `\nFor sale: L$${p.salePrice}` : ""}`, [{ label: "OK" }], { kind: "info", from: { object: p.id, name: p.name } }),
    );
    a.on("teleport", (t) => {
      if (t.state === "start") this.setStatus("online", `Teleporting${t.target ? " to " + t.target : ""}…`);
      else if (t.state === "progress") this.setStatus("online", t.message || "Teleporting…");
      else if (t.state === "failed") {
        this.setStatus("online", "");
        this.system(`Teleport failed: ${t.message || ""}`);
      } else if (t.state === "done") {
        this.setStatus("online", "");
        this.headlessCamera();
      }
    });
    let lastBlocked = { text: "", at: 0 };
    a.on("rlv-blocked", (text) => {
      const now = Date.now();
      if (text === lastBlocked.text && now - lastBlocked.at < 3000) return;
      lastBlocked = { text, at: now };
      this.system(text);
    });
    a.on("rlv-changed", change("rlv"));
    // RLV keeps track of what is worn for @getoutfit / @getattach and the locks
    if (a.rlv && a.inventory) a.inventory.onChange(() => a.rlv?.trackOutfit());
    a.on("connection", ({ stalled, silentFor }) => {
      const was = this.stalled;
      this.stalled = stalled ? silentFor : 0;
      if (!was && stalled) this.system("No answer from the simulator: the connection may be gone. Waiting for it…");
      else if (was && !stalled) this.system("The simulator answers again.");
      this.emit("change", "status");
    });
    a.on("disconnected", (reason) => {
      this.stalled = 0;
      this.agent = a; // keep the last model for the name and history
      this.balance = null;
      const wanted = reason !== "Logged out";
      this.setStatus(wanted ? "error" : "offline", wanted ? reason || "Disconnected" : "");
      this.system(wanted ? `Disconnected: ${reason || "connection lost"}` : "Logged out");
      if (wanted) this.scheduleReconnect();
      this.emit("disconnected", reason);
    });
  }

  /**
   * Without the 3D view nothing moves the agent's camera; keep it on the avatar,
   * looking where it faces, so the simulator's interest list stays around it.
   */
  headlessCamera() {
    const a = this.agent;
    if (!a || this.cameraLive) return;
    const yaw = a.bodyYaw || 0;
    const at = [Math.cos(yaw), Math.sin(yaw), 0];
    const p = a.position || [128, 128, 30];
    a.camera = { center: [p[0] - at[0] * 3, p[1] - at[1] * 3, p[2] + 1.5], at, left: [-at[1], at[0], 0], up: [0, 0, 1] };
  }

  /** The hover height was chosen: show it to everyone and keep it for this account's next logins. */
  async saveHoverHeight(z) {
    const a = this.agent;
    if (!a || !this.online) return;
    this.account.hoverHeight = a.setHoverHeight(z);
    this.host.saveAccount(this.account);
    try {
      await a.sendHoverHeight();
    } catch (e) {
      this.system(`Hover height could not be changed: ${e.message}`);
    }
  }

  /**
   * A script asks for permissions (llRequestPermissions), or for the account to
   * take part in an experience (llRequestExperiencePermissions). The script
   * waits for the answer; refusing answers with no permissions.
   */
  async onScriptQuestion(q) {
    const a = this.agent;
    const title = `${q.objectName || "Object"}${q.owner ? ` (${q.owner})` : ""}`;
    const from = { object: q.taskId, name: q.objectName, owner: q.owner, script: q.itemId };
    const list = permissionNames(q.questions).map((p) => `• ${p}`).join("\n");
    const grant = () => a.answerScriptQuestion(q, q.questions);
    const refuse = () => a.answerScriptQuestion(q, 0);
    if (q.experienceId) {
      let xp = null;
      try {
        xp = await a.experiences?.get(q.experienceId);
      } catch {
        // the name is a nicety: the question is shown without it
      }
      if (this.agent !== a) return;
      const name = xp?.name ? `"${xp.name}"` : q.experienceId;
      return this.notice(title, `asks you to take part in the experience ${name}.\n\nOnce allowed, scripts of this experience may, without asking again:\n${list || "• act for the experience"}`, [
        { label: "Allow", primary: true, fn: grant },
        { label: "Not now", fn: refuse },
        {
          label: "Block experience",
          fn: () => {
            refuse();
            a.experiences?.setPermission(q.experienceId, "block").catch((e) => this.system(`The experience could not be blocked: ${e.message}`));
          },
        },
      ], { kind: "experience", from, experience: { id: String(q.experienceId).toLowerCase(), ...(xp?.name ? { name: xp.name } : {}) } });
    }
    const debit = !!(q.questions & PERMISSION_DEBIT);
    const warn = debit ? "\n\nWarning: with this the object can take L$ from this account at any time, as much as it likes. Allow it only for an object you trust fully." : "";
    this.notice(title, `asks permission to:\n${list}${warn}`, [
      // paying out of the account is the user's decision alone (the MCP server won't press it)
      { label: "Allow", primary: !debit, fn: grant, ...(debit ? { userOnly: true } : {}) },
      { label: "Deny", fn: refuse },
    ], { kind: "permission", from, permissions: permissionNames(q.questions) });
  }

  onIM(im) {
    const a = this.agent;
    // an object's alert (llInstantMessage shown as a dialog) and a URL sent as an IM
    if (im.dialog === IM.FROM_TASK_AS_ALERT) return this.notice(im.fromName || "Object", im.text, [{ label: "OK" }], { kind: "alert", from: { name: im.fromName } });
    if (im.dialog === IM.GOTO_URL) {
      const url = im.bucket instanceof Uint8Array ? bytesToString(im.bucket) : "";
      return this.notice(im.fromName || "Notice", `${im.text}\n${url}`, isWebUrl(url) ? [{ label: "Open", primary: true, url }, { label: "Ignore" }] : [{ label: "OK" }], { kind: "url", from: { name: im.fromName } });
    }
    if (im.dialog === IM.FRIENDSHIP_ACCEPTED) return this.system(`${im.fromName || a?.nameOf?.(im.fromId) || "Someone"} accepted your friendship offer.`);
    if (im.dialog === IM.INVENTORY_ACCEPTED || im.dialog === IM.INVENTORY_DECLINED) return this.system(`${im.fromName || "Someone"} ${im.dialog === IM.INVENTORY_ACCEPTED ? "accepted" : "declined"} your inventory offer.`);
    if (im.dialog === IM.FROM_OBJECT || im.dialog === IM.FROM_TASK) return this.add("local", { cls: "object owner", who: im.fromName, text: im.text });
    if (im.dialog === IM.MESSAGE_BOX || im.fromId === NULL_UUID) return this.add("local", { cls: "system", text: `${im.fromName ? im.fromName + ": " : ""}${im.text}` });
    if (im.dialog !== IM.MESSAGE && im.dialog !== IM.SESSION_SEND) return;
    const group = im.dialog === IM.SESSION_SEND;
    const id = group ? `s:${im.sessionId}` : `im:${im.fromId}`;
    this.ensureTab(id, im.sessionName || im.fromName, group ? null : im.fromId, im.sessionId, group);
    this.add(id, { who: im.fromName, text: im.text, cls: im.offline ? "system" : "" });
  }

  onLure(im) {
    const a = this.agent;
    const acc = this.account;
    const rlv = a.rlv;
    // RLV first: @accepttp / @accepttprequest accept, @tplure refuses
    if (rlv) {
      if (im.dialog === IM.REQUEST_TELEPORT && rlv.autoAcceptTeleportRequest(im.fromId)) {
        a.offerTeleport(im.fromId);
        return this.system(`Teleport request from ${a.nameOf(im.fromId)} accepted (RLV).`);
      }
      if (im.dialog !== IM.REQUEST_TELEPORT) {
        if (rlv.autoAcceptLure(im.fromId)) {
          this.system(`Teleport offer from ${rlv.hideNames(im.fromId) ? "someone" : a.nameOf(im.fromId)} accepted (RLV).`);
          return a.acceptLure(im, { force: true });
        }
        if (!rlv.canTeleport("lure", im.fromId)) {
          this.system("A teleport offer was declined: you can't accept teleport offers at the moment (RLV).");
          return a.declineLure(im);
        }
      }
    }
    if (im.dialog === IM.REQUEST_TELEPORT) {
      return this.notice("Teleport request", `${im.fromName}: ${im.text || "requests a teleport"}`, [{ label: "Send offer", primary: true, fn: () => a.offerTeleport(im.fromId) }, { label: "Ignore" }], { kind: "teleport-request", from: { avatar: im.fromId, name: im.fromName } });
    }
    const listed = acc.acceptTeleportsFrom
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const allowed = listed.some((w) => w === "*" || w.toLowerCase() === String(im.fromId).toLowerCase());
    if (allowed || (acc.trustOwnAccounts && this.host.isOwnAccount(im.fromId))) {
      this.system(`Accepting teleport from ${im.fromName}`);
      return a.acceptLure(im);
    }
    // A listed name: the name in the offer is the sender's to write, so it only
    // counts when the grid gives that name for the sender's UUID too.
    if (listed.some((w) => sameName(w, im.fromName)) && a.fetchName) {
      return a.fetchName(im.fromId).then((real) => {
        if (real && listed.some((w) => sameName(w, real))) {
          this.system(`Accepting teleport from ${real}`);
          return a.acceptLure(im);
        }
        this.lureNotice(im);
      });
    }
    this.lureNotice(im);
  }

  lureNotice(im) {
    const a = this.agent;
    this.notice("Teleport offer", `${im.fromName}: ${im.text || "offers a teleport"}`, [
      { label: "Teleport", primary: true, fn: () => a.acceptLure(im) },
      { label: "Decline", fn: () => a.declineLure(im) },
    ], { kind: "teleport-offer", from: { avatar: im.fromId, name: im.fromName } });
  }

  // -------------------------------------------------------------------------
  // Notices (dialogs and offers waiting for an answer)
  // -------------------------------------------------------------------------
  notice(title, text, actions = [{ label: "OK" }], opts = {}) {
    const { input, kind = "notice", ...more } = opts;
    const n = { id: crypto.randomUUID(), title, text, actions, input: !!input, time: clock(), kind, ...more };
    this.notices.push(n);
    while (this.notices.length > 50) this.notices.shift();
    this.unread++;
    this.emit("notice", n);
    this.emit("change", "notices");
    return n;
  }

  answerNotice(id, index, inputText) {
    const n = this.notices.find((x) => x.id === id);
    if (!n) return;
    this.notices = this.notices.filter((x) => x !== n);
    const act = n.actions[index];
    try {
      act?.fn?.(inputText);
    } catch (e) {
      this.system(e.message);
    }
    this.emit("change", "notices");
    return act;
  }

  /** Drop every notice without answering any of them. */
  clearNotices() {
    if (!this.notices.length) return;
    this.notices = [];
    this.emit("change", "notices");
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------
  /**
   * A conversation's tab. Group chats start out of the chat bar (`shown`
   * false): their lines are kept and counted on the Groups tab until the user
   * opens the chat there.
   */
  ensureTab(id, label, target, sessionId, group = false) {
    if (!this.tabs.has(id)) {
      this.tabs.set(id, { label: label || "IM", lines: [], unread: 0, target, sessionId, group, shown: !group });
      this.emit("change", "chat");
    }
    return this.tabs.get(id);
  }

  /** A group's chat: its tab, and the session started with the grid. */
  openGroupChat(groupId, name) {
    this.ensureTab(`s:${groupId}`, name, null, groupId, true).shown = true;
    this.activeTab = `s:${groupId}`;
    this.agent?.groupMgr?.startChat(groupId);
    this.emit("change", "chat");
  }

  openIM(agentId, name) {
    this.ensureTab(`im:${agentId}`, name, agentId);
    this.activeTab = `im:${agentId}`;
    this.emit("change", "chat");
  }

  closeTab(id) {
    const t = this.tabs.get(id);
    if (!t || id === "local") return;
    if (t.group) {
      // a group chat leaves the bar but stays joined: new lines show on the Groups tab again
      t.shown = false;
      t.unread = 0;
    } else this.tabs.delete(id);
    if (this.activeTab === id) this.activeTab = "local";
    this.emit("change", "chat");
    if (t.group) this.emit("change", "groups");
  }

  add(id, line) {
    const t = this.tabs.get(id);
    if (!t) return;
    line.time = clock();
    t.lines.push(line);
    if (t.lines.length > MAX_LINES) t.lines.splice(0, t.lines.length - MAX_LINES);
    t.unread++;
    // a group chat out of the chat bar counts on the Groups tab only, not on the account
    if (t.shown !== false && !line.cls?.includes("self") && !line.cls?.includes("system")) this.unread++;
    this.emit("line", id, line);
    this.emit("change", "chat");
    if (t.group) this.emit("change", "groups");
  }

  system(text) {
    this.add("local", { cls: "system", text });
  }

  /** Send what was typed into a chat tab. Local chat takes "/channel text". */
  send(tabId, text, type = 1) {
    const a = this.agent;
    if (!a || !this.online || !text.trim()) return;
    const t = this.tabs.get(tabId);
    if (tabId === "local") {
      let channel = 0, msg = text;
      const m = text.match(/^\/(-?\d+)\s+(.*)$/s);
      if (m) {
        channel = parseInt(m[1], 10);
        msg = m[2];
      }
      a.say(msg, channel, type);
      if (channel !== 0) this.add("local", { cls: "self system", text: `(channel ${channel}) ${msg}` });
    } else if (t?.target) {
      a.sendIM(t.target, text);
      this.add(tabId, { cls: "self", who: a.fullName, text });
      this.emit("im-sent", t.target, text);
    } else if (t?.sessionId) {
      a.sendIM(t.sessionId, text, { dialog: IM.SESSION_SEND, sessionId: t.sessionId, groupName: t.label });
      this.add(tabId, { cls: "self", who: a.fullName, text });
    }
  }

  /** The AI answered an IM (ai/im.js): show it in that IM's tab. */
  noteAiIm(toId, name, text) {
    const id = `im:${toId}`;
    this.ensureTab(id, name || this.agent?.nameOf?.(toId) || "IM", toId);
    this.add(id, { cls: "self ai", who: `${this.agent?.fullName || this.label} (AI)`, text });
  }

  /** The conversations in the chat bar: nearby chat, IMs and the group chats opened there. */
  barTabs() {
    return [...this.tabs].filter(([, t]) => t.shown !== false);
  }

  /** Unread lines of group chats not in the chat bar, by group id. */
  groupUnread() {
    const out = new Map();
    for (const t of this.tabs.values()) if (t.group && t.shown === false && t.unread) out.set(t.sessionId, t.unread);
    return out;
  }

  markSeen(tabId) {
    const t = this.tabs.get(tabId);
    if (t) t.unread = 0;
    this.unread = 0;
  }
}
