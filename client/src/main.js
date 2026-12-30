// Jitteron Multiviewer: several Second Life accounts at once. Every account runs
// headless (no renderer); 3D graphics can be turned on for one account at a time.
import "./styles.css";
import "./tools.css";
import { CONTROL } from "./session/agent.js";
import { PCODE_AVATAR, ownedBy } from "./world/objects.js";
import { Minimap } from "./ui/minimap.js";
import { WorldMap } from "./ui/worldmap.js";
import { dragState } from "./ui/inventory-ui.js";
import { ASSET } from "./session/inventory.js";
import { systemAvatarHidden, setSystemAvatarHidden } from "./session/system-avatar.js";
import { anonymName } from "./session/rlv.js";
import { keyName, maskName, commandFor, ONE_SHOT } from "./ui/keymap.js";
import { GFX_DEFAULTS } from "./render/gfx-options.js";
import { ENVIRONMENT_CHOICES } from "./world/environment.js";
import { loadAccounts, saveAccounts, newAccount, hashPassword } from "./multi/accounts.js";
import { Session, isWebUrl } from "./multi/session.js";
import { GraphicsView } from "./multi/graphics.js";
import { SessionTools } from "./multi/tools.js";
import { HeadlessMusic } from "./multi/music.js";
import { McpService, DEFAULT_PORT as MCP_DEFAULT_PORT } from "./mcp/bridge.js";
import mcpGuidePdf from "../../docs/guides/vscode-claude.pdf?url"; // Settings → AI agents → Guide
import { IS_TAURI, nativeFetch, saveFile } from "./net/platform.js";
import { AiService } from "./ai/engine.js";
import { AiChatWindow } from "./ai/ui.js";
import { SharedSettingsView, UsageView, usageAccounts } from "./ai/shared-ui.js";
import { confirmBox, popupMenu } from "./ui/floater.js";
import { leaveGroup } from "./ui/groups-ui.js";
import { defaultStore } from "./ai/store.js";
import { ChatLogger } from "./chatlog/logger.js";
import { canPickFolder, savedFolder } from "./chatlog/store.js";
import { ChatHistoryUI } from "./ui/chat-history.js";
import { Capture } from "./gallery/capture.js";
import { clock } from "./gallery/media.js";
import { GalleryUI } from "./ui/gallery.js";
import { payDialog } from "./ui/pay-dialog.js";
import { FLAGS_TAKES_MONEY } from "./session/agent.js";

const $ = (id) => document.getElementById(id);
for (const el of document.querySelectorAll(".build-id")) el.textContent = __BUILD__;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const SETTINGS_KEY = "jitteron-mv.settings";
const SMALL_DEVICE = matchMedia("(pointer: coarse)").matches || (navigator.deviceMemory > 0 && navigator.deviceMemory <= 4);
const settings = Object.assign(
  {
    backend: "auto",
    drawDistance: 64, // with graphics
    botDrawDistance: 32, // without
    maxParticles: 100,
    maxTextureSize: SMALL_DEVICE ? 512 : 1024,
    assetDetail: "full",
    loadTextures: true,
    showHoverText: true,
    showOwnName: false,
    environment: "shared",
    focused: null,
    sideTab: "people",
  },
  safeJson(() => localStorage.getItem(SETTINGS_KEY)) || {},
);
settings.graphics = { ...GFX_DEFAULTS, ambientOcclusion: false, mirrors: false, ssr: false, shadows: 0, localLights: 0, ...(settings.graphics || {}) };
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}
function safeJson(fn) {
  try {
    return JSON.parse(fn());
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Accounts and sessions
// ---------------------------------------------------------------------------
let accounts = loadAccounts();
const sessions = new Map(); // account id -> Session
const host = {
  settings,
  isOwnAccount: (agentId) => [...sessions.values()].some((s) => s.agent?.agentId && s.agent.agentId === agentId),
  saveAccount: () => persistAccounts(),
};
// AI chat (ai/): Grok chatting as an account, as AIChat does through an attachment. The
// desktop app calls xAI directly; a browser goes through the relay's /api/ai (no CORS),
// which wants the relay token of any logged-in account.
const relayToken = () => [...sessions.values()].map((s) => s.agent?.login?.relayToken).find(Boolean) || "";
const aiFetch = IS_TAURI
  ? (url, init) => nativeFetch(url, init)
  : (url, init) => {
      const path = ["/chat/completions", "/responses", "/models", "/tts/voices", "/tts"].find((p) => url.endsWith(p)) || "/";
      return fetch(`/api/ai${path}`, { ...init, headers: { ...init.headers, "X-AI-Base": url.slice(0, url.length - path.length), "X-Relay-Token": relayToken() } });
    };
const ai = new AiService({ settings, saveSettings, store: defaultStore(), fetch: aiFetch, isOwnAccount: host.isOwnAccount });
let aiWindow = null;
/** The AI chat window; with a tab (and a person on the IMs tab), opens it there instead of toggling. */
function openAiChat(tab, personId) {
  if (!aiWindow) {
    aiWindow = new AiChatWindow(ai, { toast: (title, text) => toast(title, text, [{ label: "OK" }], 6000), place: placeFloater, openSettings: () => openSettingsAt("ai") });
    aiWindow.f.el.classList.add("workspace");
  }
  const s = focused();
  aiWindow.setChat(s ? ai.chatFor(s) : null);
  if (!tab) return aiWindow.toggle();
  aiWindow.show();
  aiWindow.setTab(tab);
  if (personId) aiWindow.openPerson(personId, true);
}
const graphics = new GraphicsView($("view-host"), settings);
let capture = null; // pictures and videos of the 3D view (set up with the chat logs, below)
let gallery = null;
// parcel music (see "Parcel music" below)
let musicId = null; // the account streaming (or asked to: it follows the account from parcel to parcel)
let audioSession = null; // the account whose sound the 3D view plays
const headless = new Map(); // account id -> HeadlessMusic
const pctText = (v) => `${Math.round(v * 100)}%`;
let focusedId = null;
let blankPage = false; // the logo was clicked: a blank page instead of an account
const tools = new Map(); // account id -> SessionTools (inventory, outfits, search, build)
const worldFor = (s) => (s && graphics.session === s && graphics.active ? graphics.world : null);

function toolsFor(s) {
  let t = tools.get(s.id);
  if (!t) {
    t = new SessionTools(s, { worldFor, toast, openIM: (sess, id) => openIM(sess, id), openGroupChat: (sess, id, name) => openGroupChat(sess, id, name), place: (el) => (placeFloater(el), queueMicrotask(syncDock)), maxTextureSize: () => settings.maxTextureSize, editObject: (sess, e) => editObject(sess, e), pay: (sess, to) => openPay(sess, to) });
    t.visible = s.id === focusedId;
    tools.set(s.id, t);
  }
  return t;
}

/**
 * The single-account viewer places its windows under a thin top bar on a full-window view;
 * here they move into the centre pane, keeping their order left to right.
 */
function placeFloater(el) {
  const c = $("center").getBoundingClientRect();
  const left = parseFloat(el.style.left) || 0, top = parseFloat(el.style.top) || 0;
  const w = parseFloat(el.style.width) || 400, h = parseFloat(el.style.height) || 400;
  const x = Math.min(Math.max(c.left + 8, c.left + left), innerWidth - w - 8);
  const y = Math.max(c.top + 8, c.top + 8 + (top - 56));
  el.style.left = `${Math.max(0, x)}px`;
  el.style.top = `${y}px`;
  el.style.height = `${Math.min(h, innerHeight - y - 8)}px`;
}

function sessionFor(acc) {
  let s = sessions.get(acc.id);
  if (!s) {
    s = new Session(acc, host);
    sessions.set(acc.id, s);
    s.on("change", (what) => {
      dirty.add("accounts");
      if (s.id === focusedId) dirty.add(what);
      if (what === "rlv" && s.id === focusedId) applyRlvInterface(s);
      scheduleRender();
    });
    s.on("line", (tab, line) => s.id === focusedId && tab === s.activeTab && appendLine(line));
    s.on("line", (tab, line) => chatLog.record(s, tab, line));
    s.on("notice", (n) => noticeToast(s, n));
    const aiChat = ai.chatFor(s);
    aiChat.on("change", (what) => {
      if (what === "settings" || what === "all") {
        dirty.add("accounts");
        scheduleRender();
      }
      // the AI bar and the "AI" marks on the IM tabs
      if (s.id === focusedId && (what === "im" || what === "settings" || what === "all")) {
        dirty.add("chat");
        scheduleRender();
      }
    });
    // IMs you write yourself: the AI keeps them as its own lines and leaves that conversation to you a while
    s.on("im-sent", (to, text) => aiChat.im.onOwnIm(to, text));
    s.on("agent", (agent) => {
      toolsFor(s).attach(agent);
      markWorkspace(toolsFor(s));
      aiChat.attach(agent);
      wireAO(s, agent);
      if (s.id === focusedId) {
        dirty.add("all");
        scheduleRender();
      }
    });
    s.on("disconnected", () => {
      dropMusic(s);
      tools.get(s.id)?.dispose();
      if (s.id === focusedId) closePanels();
    });
  }
  s.account = acc;
  return s;
}
for (const a of accounts) sessionFor(a);

const focused = () => sessions.get(focusedId) || null;
const onlineSessions = () => [...sessions.values()].filter((s) => s.online);

function persistAccounts() {
  saveAccounts(accounts);
}

function focus(id) {
  if (id) blankPage = false;
  const prev = focused();
  const changed = prev?.id !== id;
  if (prev && changed) {
    stopMoving(prev);
    if (prev.agent?.mouselook) setMouselook(false, { force: true, session: prev });
  }
  focusedId = sessions.has(id) ? id : null;
  settings.focused = focusedId;
  saveSettings();
  graphics.setPaused(!graphics.session || graphics.session.id !== focusedId);
  // each account's tool windows show only while it is on screen
  for (const [tid, t] of tools) t.setVisible(tid === focusedId);
  const s = focused();
  if (s) s.markSeen(s.activeTab);
  if (changed) {
    shapeBytes = null;
    aiWindow?.setChat(s ? ai.chatFor(s) : null);
    refreshPanels();
    if (s) applyRlvInterface(s);
  }
  dirty.add("all");
  scheduleRender();
}

// ---------------------------------------------------------------------------
// Rendering (batched once per animation frame)
// ---------------------------------------------------------------------------
const dirty = new Set(["all"]);
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const all = dirty.has("all");
    const d = new Set(dirty);
    dirty.clear();
    if (all || d.has("accounts") || d.has("status") || d.has("place")) renderAccounts();
    if (all) renderSession();
    else {
      if (d.has("status") || d.has("place")) renderTop(), renderCenter();
      if (d.has("chat")) renderChatTabs(), renderChatLog(false);
      if (d.has("people") || d.has("place")) renderPeople();
      if (d.has("friends")) renderFriends();
      if (d.has("groups")) renderGroups();
      if (d.has("notices")) renderNotices();
      if (d.has("rlv")) renderRlv(), renderTop();
      if (d.has("place")) renderAO();
    }
  });
}

const STATE_TEXT = { offline: "Offline", connecting: "Connecting…", online: "Online", input: "Waiting for you", error: "Error" };

const lindens = (n) => `L${Number(n).toLocaleString("en-US")}`;

/** The Pay dialog, from account `s` (to someone chosen there, or `to`). */
function openPay(s, to = null) {
  if (!s?.online) return toast("Pay", `${s?.label || "The account"} is not online.`);
  return payDialog({ sessions: [...sessions.values()], from: s, to, toast: (title, text) => toast(title, text) });
}

function placeText(s) {
  const a = s.agent;
  if (!s.online || !a?.region) return null;
  if (a.rlv?.hideLocation()) return "(Region hidden)";
  const p = a.position || [0, 0, 0];
  const parcel = a.parcel?.name?.trim();
  return `${parcel ? parcel + ", " : ""}${a.region.name || "…"} (${Math.round(p[0])}, ${Math.round(p[1])}, ${Math.round(p[2])})`;
}

function subText(s) {
  if (s.reconnectAt) return `${s.statusText ? s.statusText + " · " : ""}retrying in ${Math.max(0, Math.round((s.reconnectAt - Date.now()) / 1000))} s`;
  if (s.online && s.stalled) return `No answer for ${Math.round(s.stalled / 1000)} s…`;
  if (s.online) return s.statusText || placeText(s) || "Arriving…";
  return s.statusText || STATE_TEXT[s.state];
}

// The list is updated in place (it changes every second): rebuilding it would
// detach an entry between mouse down and up and lose the click.
const accountItems = new Map(); // account id -> { li, dot, name, ai, gfx, badge, go, sub }
function accountItem(s) {
  let it = accountItems.get(s.id);
  if (it) return it;
  const el = (tag, className, props = {}) => Object.assign(document.createElement(tag), { className, ...props });
  it = {
    li: el("li", "account"),
    dot: el("span", "dot"),
    name: el("span", "name"),
    gfx: el("span", "chip gfx", { textContent: "3D", title: "3D graphics are on for this account" }),
    ai: el("span", "chip ai", { textContent: "AI", title: "AI agents may use this account (MCP)" }),
    grok: el("span", "chip grok", { textContent: "Chat AI", title: "The AI chat (Grok) talks as this account: in nearby chat, IMs or both" }),
    music: el("span", "chip music", { textContent: "♫", title: "Streaming this account's parcel music" }),
    badge: el("span", "badge"),
    go: el("button", "go", { type: "button" }),
    edit: el("button", "edit", { type: "button", textContent: "⚙", title: "Account… (this account's settings)", ariaLabel: "Account settings" }),
    remove: el("button", "remove", { type: "button", textContent: "×", title: "Remove this account from the viewer" }),
    initial: el("span", "initial"),
    sub: el("span", "sub"),
    money: el("button", "money", { type: "button", hidden: true }),
  };
  const chips = el("span", "chips");
  chips.append(it.music, it.grok, it.ai, it.gfx, it.badge, it.go, it.edit, it.remove);
  it.li.append(it.dot, it.initial, it.name, chips, it.sub, it.money);
  it.money.onclick = (e) => {
    e.stopPropagation();
    openPay(s);
  };
  it.li.onclick = () => focus(s.id);
  it.edit.onclick = (e) => {
    e.stopPropagation();
    openAccountDialog(s.account);
  };
  it.remove.onclick = (e) => {
    e.stopPropagation();
    removeAccount(s.account);
  };
  it.go.onclick = (e) => {
    e.stopPropagation();
    if (s.online) s.logout();
    else loginSession(s);
  };
  accountItems.set(s.id, it);
  return it;
}
const setText = (el, t) => el.textContent !== t && (el.textContent = t);

function renderAccounts() {
  const list = $("accounts");
  const wanted = [];
  for (const acc of accounts) {
    const s = sessionFor(acc);
    const it = accountItem(s);
    it.li.classList.toggle("focused", s.id === focusedId);
    it.li.title = `${s.label} — ${STATE_TEXT[s.state]}${s.stalled ? " (no answer from the simulator)" : ""}`;
    it.dot.className = `dot ${s.state}${s.stalled ? " stalled" : ""}`;
    setText(it.name, s.label);
    setText(it.initial, (s.label.match(/[\p{L}\p{N}]/u)?.[0] || "?").toUpperCase());
    it.gfx.hidden = !s.rendered;
    it.ai.hidden = !s.account.mcp;
    it.grok.hidden = !(ai.chats.get(s.id)?.chat.enabled || ai.chats.get(s.id)?.chat.imEnabled);
    const streaming = musicId === s.id;
    it.music.hidden = !streaming;
    it.li.classList.toggle("streaming", streaming);
    if (streaming) it.music.classList.toggle("error", !!musicOf(s)?.music.error && !musicOf(s)?.music.playing);
    const unread = s.unread && s.id !== focusedId;
    it.badge.hidden = !unread;
    if (unread) setText(it.badge, s.unread > 99 ? "99+" : String(s.unread));
    const busy = s.state === "connecting";
    setText(it.go, s.online ? "Log out" : busy ? "…" : "Log in");
    it.go.disabled = busy;
    setText(it.sub, subText(s));
    const money = s.online && s.balance != null;
    it.money.hidden = !money;
    if (money) {
      setText(it.money, lindens(s.balance));
      it.money.title = `${s.label} has ${lindens(s.balance)}. Click to pay someone from this account.`;
    }
    wanted.push(it.li);
  }
  for (const [id, it] of accountItems) if (!sessions.has(id)) (it.li.remove(), accountItems.delete(id));
  if (wanted.some((li, i) => list.children[i] !== li) || list.children.length !== wanted.length) list.replaceChildren(...wanted);
  const n = onlineSessions().length;
  const known = onlineSessions().filter((s) => s.balance != null);
  const total = known.reduce((sum, s) => sum + s.balance, 0);
  $("online-count").textContent = accounts.length ? `${n} of ${accounts.length} online${known.length > 1 ? ` · ${lindens(total)} in all` : ""}` : "No accounts yet";
}

function renderSession() {
  const s = focused();
  $("welcome").hidden = !!s || blankPage;
  $("session").hidden = !s;
  $("homepage").hidden = !!s || !blankPage;
  if (!s) return renderDialogs();
  renderTop();
  renderCenter();
  renderSideTabs();
  renderPeople();
  renderFriends();
  renderGroups();
  renderNotices();
  renderInfo();
  renderRlv();
  renderChatTabs();
  renderChatLog(true);
}

/** The RLV tab: whether RLV is on for the account, and what restricts it now. */
function renderRlv() {
  const s = focused();
  if (!s) return;
  const rlv = s.online ? s.agent?.rlv : null;
  $("rlv-status").textContent = rlv
    ? "RLV is on: scripts in this account's attachments can restrict it. Turn it off in Account… (from the next login)."
    : s.account.rlv
      ? "RLV is on for this account from its next login."
      : "RLV is off for this account. Turn it on in Account… (from the next login).";
  if (!rlv) return ($("rlv-list").textContent = "");
  const objs = rlv.describe();
  $("rlv-list").textContent = objs.length ? objs.map((o) => `${o.name || o.id}:\n  ${o.rules.join("\n  ")}`).join("\n") : "No restrictions.";
}

/** Close what RLV hides now (on the account on screen). */
function applyRlvInterface(s) {
  const rlv = s.online ? s.agent?.rlv : null;
  renderRlv();
  if (!rlv) {
    $("minimap-wrap").hidden = false;
    return;
  }
  const t = tools.get(s.id);
  if (!rlv.canShowInventory()) syncDock();
  $("minimap-wrap").hidden = !rlv.canSeeMinimap();
  if (!rlv.canSeeWorldMap() && !$("panel-map").hidden) closePanels();
  if ((rlv.has("edit") || rlv.has("interact")) && t?.buildUI?.selection?.length) t.buildUI.deselectAll();
  dirty.add("people");
  dirty.add("place");
  scheduleRender();
}

function renderTop() {
  renderMusicUI();
  const s = focused();
  if (!s) return;
  const a = s.agent;
  $("s-dot").className = `dot ${s.state}${s.stalled ? " stalled" : ""}`;
  $("s-name").textContent = s.label;
  const money = $("s-money");
  money.hidden = !(s.online && s.balance != null);
  if (!money.hidden) {
    setText(money, lindens(s.balance));
    money.title = `${s.label} has ${lindens(s.balance)}. Click to pay someone.`;
  }
  $("s-place").textContent = s.online && !s.stalled ? [s.statusText, placeText(s)].filter(Boolean).join(" · ") : subText(s);
  const on = s.online;
  for (const id of ["tp-go", "tp-home", "sethome-btn", "bring-btn"]) $(id).disabled = !on;
  $("bring-btn").disabled = !on || onlineSessions().length < 2;
  const gfxHere = graphics.session === s;
  const btn = $("gfx-btn");
  btn.textContent = gfxHere ? "3D on" : "3D off";
  btn.classList.toggle("on", gfxHere);
  btn.title = gfxHere
    ? "Turn 3D graphics off for this account"
    : graphics.session
      ? `Move 3D graphics here from ${graphics.session.label} (only one account at a time)`
      : "Turn 3D graphics on for this account (only one account at a time)";
  renderEnvPicker();
  renderCapture();
  $("search-btn").disabled = !on;
  $("fav-btn").disabled = !on;
  for (const b of document.querySelectorAll("#s-tools [data-panel]")) b.disabled = !on && b.dataset.panel !== "media";
  sideTabButton("ao").classList.toggle("on", !!(on && a.ao?.enabled && a.ao.current));
  // Firestorm's stand / stop flying bar
  $("stand-btn").hidden = !(on && a.sitting);
  $("stop-fly-btn").hidden = !(on && a.flying && !a.sitting);
  $("stand-stop").hidden = $("stand-btn").hidden && $("stop-fly-btn").hidden;
}

// environment beside the 3D button, while this account has the 3D view
function renderEnvPicker() {
  const pick = $("view-env");
  pick.hidden = !graphics.session || graphics.session !== focused();
  // RLV's @setenv_daytime can hold another time than the saved setting: show what is drawn
  if (!pick.hidden) pick.value = graphics.environment?.choice ?? settings.environment;
}

let minimap = null;
function renderCenter() {
  const s = focused();
  if (!s) return;
  const gfxHere = graphics.session === s;
  $("center").classList.toggle("rendered", gfxHere && graphics.active);
  // where the graphics are, when they aren't here
  const other = graphics.session && graphics.session !== s ? graphics.session : null;
  const banner = $("gfx-elsewhere");
  banner.hidden = !other;
  if (!banner.childElementCount) {
    banner.append(
      Object.assign(document.createElement("span"), { className: "text" }),
      button("Show it", () => graphics.session && focus(graphics.session.id)),
      button("Move here", () => focused() && toggleGraphics(focused())),
    );
  }
  if (other) setText(banner.querySelector(".text"), `3D graphics are on for ${other.label}.`);
  // the mini-map follows the session's current agent
  if (s.agent && s.online) {
    if (!minimap || minimap.agent !== s.agent) {
      const c = Object.assign(document.createElement("canvas"), { width: 256, height: 256 });
      $("minimap-wrap").replaceChildren(c);
      minimap = new Minimap(c, s.agent, (x, y) => {
        const a = s.agent;
        if (!a?.region) return;
        const z = a.region.heightmap.sample(x, y) + 1;
        a.teleportTo(a.region.name, x, y, z, { kind: "local" }).catch((e) => s.system(e.message));
      });
    }
  } else if (minimap) {
    minimap = null;
    $("minimap-wrap").replaceChildren();
  }
  renderHover();
  renderQuickInfo();
  renderLoginPane();
}

// Hover height, along the bottom with and without 3D. Moving the slider shows on our own
// avatar at once; letting go sends it, as in Firestorm.
let hoverShown = null; // the session the bar shows
let hoverDragging = false;
function renderHover() {
  const s = focused();
  const a = s?.online ? s.agent : null;
  const ok = !!a?.canHover;
  for (const id of ["hover-range", "hover-num", "hover-reset"]) $(id).disabled = !ok;
  $("hover-range").title = ok ? "Move your avatar up or down. Everyone sees it." : a ? "Not available in this region (yet)" : "Log in to change the hover height";
  if (s === hoverShown && (hoverDragging || document.activeElement === $("hover-num"))) return;
  hoverShown = s;
  showHover(a ? a.currentHover : s?.account.hoverHeight ?? 0);
}
function showHover(z) {
  $("hover-range").value = z;
  $("hover-num").value = Number(z).toFixed(2);
}
function previewHover(z) {
  const s = focused();
  if (s?.online) s.agent.setHoverHeight(z);
}
function commitHover(z) {
  hoverDragging = false;
  const s = focused();
  if (!s?.online) return;
  s.saveHoverHeight(z);
  showHover(s.agent.currentHover);
}
$("hover-range").oninput = (e) => {
  hoverDragging = true;
  $("hover-num").value = Number(e.target.value).toFixed(2);
  previewHover(e.target.value);
};
$("hover-range").onchange = (e) => commitHover(e.target.value);
// after the mouse, the movement keys walk again instead of moving the slider
$("hover-range").onpointerup = (e) => setTimeout(() => e.target.blur());
$("hover-num").onchange = (e) => commitHover(e.target.value);
$("hover-num").onkeydown = (e) => e.key === "Enter" && e.target.blur();
$("hover-reset").onclick = () => commitHover(0);

function renderQuickInfo() {
  const s = focused();
  const a = s?.agent;
  const rows = [];
  if (s?.online && a) {
    if (a.rlv?.hideLocation()) rows.push(["Region", "(hidden by RLV)"]);
    else {
      rows.push(["Region", a.region?.name || "…"]);
      if (a.parcel?.name) rows.push(["Parcel", a.parcel.name]);
      const p = a.position || [0, 0, 0];
      rows.push(["Position", p.map((v) => Math.round(v)).join(", ")]);
    }
    rows.push(["State", a.sitting ? "Sitting" : a.flying ? "Flying" : "Standing"]);
    if (s.balance != null) rows.push(["Balance", `L$${s.balance}`]);
    rows.push(["Nearby", `${nearby(s).length} avatars`]);
  }
  kv($("quick-info"), rows);
}

function renderLoginPane() {
  const s = focused();
  if (!s) return;
  const show = !s.online;
  $("login-pane").hidden = !show;
  if (!show) return;
  const n = s.needs;
  $("lp-title").textContent = s.state === "connecting" ? `Connecting ${s.label}…` : `Log in ${s.label}`;
  const st = $("lp-status");
  st.textContent = n?.kind === "tos" ? "Review the message below, tick “I agree”, then log in again." : n?.message || subText(s);
  st.classList.toggle("error", s.state === "error");
  const needPass = !s.account.passHash || n?.kind === "password";
  $("lp-password-row").hidden = !needPass;
  $("lp-remember-row").hidden = !needPass;
  $("lp-mfa-row").hidden = n?.kind !== "mfa";
  $("lp-tos-row").hidden = n?.kind !== "tos";
  if (n?.kind === "tos") $("lp-tos-text").textContent = n.message;
  $("lp-submit").disabled = s.state === "connecting";
  $("lp-cancel").hidden = !s.reconnectAt;
}

// The side column: three groups of tabs (Social, Me, World); the tab row shows the group's tabs.
const sideTabButton = (side) => $("side-tabs").querySelector(`[data-side="${side}"]`);
const catOf = (side) => sideTabButton(side)?.dataset.cat || "social";
function renderSideTabs() {
  if (!sideTabButton(settings.sideTab)) settings.sideTab = "people";
  const cat = catOf(settings.sideTab);
  for (const b of document.querySelectorAll("#side-cats [data-cat]")) {
    b.classList.toggle("active", b.dataset.cat === cat);
    b.setAttribute("aria-selected", String(b.dataset.cat === cat));
  }
  for (const b of document.querySelectorAll("#side-tabs [data-side]")) {
    b.hidden = b.dataset.cat !== cat;
    b.classList.toggle("active", b.dataset.side === settings.sideTab);
  }
  for (const p of document.querySelectorAll("#side [data-pane]")) p.hidden = p.dataset.pane !== settings.sideTab;
  syncDock();
}

/** Show a side tab (and its group), as a click on it does. */
function showSide(side) {
  settings.lastSideTab ??= {};
  settings.lastSideTab[catOf(side)] = side;
  settings.sideTab = side;
  saveSettings();
  renderSideTabs();
  renderPeople();
  renderFriends();
  renderGroups();
  renderNotices();
  renderInfo();
  renderRlv();
  renderAO();
}

// Inventory, outfits and build are the account's tool windows (multi/tools.js), shown in
// the side column while their tab is: the window of the account on screen, in its dock.
const DOCKED = { profile: "profileEditUI", inventory: "inventoryUI", outfits: "outfitsUI", build: "buildUI" };
function syncDock() {
  const s = focused();
  const ft = s ? tools.get(s.id) : null;
  const rlv = s?.online ? s.agent?.rlv : null;
  for (const t of tools.values()) {
    for (const [pane, key] of Object.entries(DOCKED)) {
      const u = t[key];
      if (!u) continue;
      const f = u.f;
      f.el.classList.add("docked");
      f.el.classList.remove("workspace");
      const host = $(`${pane}-dock`);
      if (f.el.parentElement !== host) host.append(f.el);
      const blocked = pane === "inventory" && rlv && !rlv.canShowInventory();
      const want = t === ft && !!s?.online && settings.sideTab === pane && !blocked;
      if (want && !f.open) f.show();
      else if (!want && f.open) {
        f.hide();
        if (key === "buildUI") u.deselectAll?.(); // build mode ends with its tab
      }
    }
  }
  const hint = (pane, text) => {
    const p = $(`${pane}-dock`).querySelector(".dock-empty");
    const shown = ft?.[DOCKED[pane]]?.f.open;
    p.hidden = !!shown;
    if (!shown) p.textContent = text;
  };
  const off = !s?.online ? "Log this account in first." : null;
  hint("inventory", off || (rlv && !rlv.canShowInventory() ? "Your inventory is hidden at the moment (RLV)." : "Loading…"));
  hint("outfits", off || "Loading…");
  hint("profile", off || "Loading…");
  hint("build", off || "Building needs 3D graphics: turn 3D on for this account (3D off, top right of the view).");
}

/** The Groups tab: the account's groups, the active one, and finding or making groups. */
/** New group chat lines (of chats not in the chat bar): on the Groups tab and the Social category. */
function renderGroupBadges(s) {
  const n = [...s.groupUnread().values()].reduce((a, b) => a + b, 0);
  const groups = s.groupUnread().size;
  for (const id of ["groups-badge", "groups-badge-cat"]) {
    const b = $(id);
    b.hidden = !n;
    b.textContent = n > 99 ? "99+" : String(n);
    b.title = n ? `${n} new group chat message${n === 1 ? "" : "s"} in ${groups} group${groups === 1 ? "" : "s"}` : "";
  }
}

function renderGroups() {
  const s = focused();
  if (s) renderGroupBadges(s);
  if (!s || settings.sideTab !== "groups") return;
  const a = s.agent;
  const groups = s.online && a ? [...(a.groups || [])].sort((x, y) => x.name.localeCompare(y.name)) : [];
  const activeId = a?.activeGroup?.id;
  const sel = $("active-group");
  const options = [["00000000-0000-0000-0000-000000000000", "None"], ...groups.map((g) => [g.id, g.name])];
  if (sel.options.length !== options.length || options.some(([v, l], i) => sel.options[i].value !== v || sel.options[i].text !== l)) {
    sel.replaceChildren(...options.map(([v, l]) => new Option(l, v)));
  }
  sel.value = groups.some((g) => g.id === activeId) ? activeId : options[0][0];
  sel.disabled = !s.online;
  $("groups-find").disabled = $("groups-create").disabled = !s.online;
  const list = $("groups-list");
  if (list._owner !== a) (list._rows = new Map()), (list._owner = a);
  syncList(list, groups, (g) => g.id, (g) => {
    const li = document.createElement("li");
    li.classList.add("person");
    li.title = "Click for the group's profile, members, roles and notices";
    const name = Object.assign(document.createElement("span"), { className: "name" });
    const tag = Object.assign(document.createElement("span"), { className: "dist" });
    const badge = Object.assign(document.createElement("span"), { className: "badge", hidden: true });
    li.onclick = (e) => !e.target.closest("button") && toolsFor(s).showGroup({ kind: "group", id: g.id, name: g.name });
    const chat = button("Chat", () => openGroupChat(s, g.id, g.name));
    const leave = button("Leave", async () => {
      leave.disabled = true; // no question, unless getting back in costs money
      await leaveGroup(a.groupMgr, g.id, g.name, (t, text) => toast(t, text, undefined, undefined, s.label));
      leave.disabled = false;
    });
    leave.className = "danger";
    leave.title = "Leave this group";
    li.append(name, badge, tag, chat, leave);
    return {
      li,
      update(x) {
        setText(name, x.name);
        const n = s.groupUnread().get(x.id) || 0;
        badge.hidden = !n;
        setText(badge, n > 99 ? "99+" : String(n));
        badge.title = n ? `${n} new message${n === 1 ? "" : "s"}: Chat opens them` : "";
        li.classList.toggle("unread", !!n);
        chat.title = n ? `Open the group chat (${n} new)` : "Open the group chat";
        setText(tag, a.activeGroup?.id === x.id ? "active" : x.acceptNotices === false ? "no notices" : "");
      },
    };
  }, s.online ? "No groups yet" : "Offline");
  $("groups-count").textContent = s.online ? `${groups.length} group${groups.length === 1 ? "" : "s"}` : "";
}
// Only a pick from the open list changes the group. With the list closed, arrow
// keys and typed letters change a focused <select> at once (walking with the
// arrow keys after touching it did): those changes are undone, not sent.
let groupKey = { key: "", at: 0 };
$("active-group").addEventListener("keydown", (e) => (groupKey = { key: e.key, at: performance.now() }));
$("active-group").addEventListener("wheel", (e) => e.preventDefault(), { passive: false });
$("active-group").onchange = () => {
  const sel = $("active-group");
  const s = focused();
  const typed = performance.now() - groupKey.at < 250 && groupKey.key !== "Enter" && groupKey.key !== " ";
  sel.blur(); // so later key presses do not land on it
  if (!s?.online || typed) return renderGroups();
  s.agent.groupMgr.activate(sel.value);
};
$("groups-find").onclick = () => {
  const s = focused();
  const u = s && tools.get(s.id)?.searchUI;
  if (!u) return;
  if (!u.f.open) u.toggle();
  u.select("groups");
  u.$(".q").focus();
};
$("groups-create").onclick = () => {
  const s = focused();
  if (needOnline(s, "Groups")) toolsFor(s).createGroup();
};

function nearby(s) {
  const a = s.agent;
  if (!a?.region) return [];
  const me = a.position;
  const seen = new Map();
  for (const r of a.regions.values()) {
    const dx0 = r.originX - a.region.originX, dy0 = r.originY - a.region.originY;
    for (const c of r.coarse) {
      if (!c.id || c.id === a.agentId) continue;
      seen.set(c.id, { id: c.id, d: Math.hypot(c.x + dx0 - me[0], c.y + dy0 - me[1]) });
    }
    for (const o of r.objects.values()) {
      if (o.pcode !== PCODE_AVATAR || o.fullId === a.agentId || o.parentId) continue;
      seen.set(o.fullId, { id: o.fullId, d: Math.hypot(o.position[0] + dx0 - me[0], o.position[1] + dy0 - me[1], o.position[2] - me[2]) });
    }
  }
  return [...seen.values()].sort((x, y) => x.d - y.d);
}

/**
 * Move the 3D view's camera to an avatar. One too far away to be drawn is known
 * only from the region's map: the camera goes there, and closes in on the avatar
 * when the simulator has sent it. Moving or Esc brings the camera back.
 */
function lookAtAvatar(s, id) {
  const a = s.agent;
  const world = worldFor(s);
  if (!world) {
    return toast("Camera", `Moving the camera needs 3D graphics, which are off for ${s.label}.`, [
      { label: "Turn on 3D", primary: true, fn: async () => {
        if (graphics.session !== s) await toggleGraphics(s);
        if (worldFor(s)) lookAtAvatar(s, id);
      } },
      { label: "Cancel" },
    ]);
  }
  const lim = a.rlv?.camera();
  if (lim?.unlock) return s.system("The camera can't be moved at the moment (RLV).");
  if (a.mouselook) setMouselook(false, { session: s });
  goHome(); // a window such as the profile would cover the view
  if (world.focusOnAvatar(id)) return;
  for (const r of a.regions.values()) {
    const c = r.coarse.find((x) => x.id === id);
    if (!c) continue;
    // the map gives heights in steps of 4 m, and 0 or 1020 for "unknown"
    const z = c.z > 0 && c.z < 1020 ? c.z : r.heightmap.sample(c.x, c.y) + 1;
    world.focusOnPlace([c.x + r.originX - a.region.originX, c.y + r.originY - a.region.originY, z]);
    const focus = world.cam.focus;
    let tries = 20;
    const timer = setInterval(() => {
      const moved = worldFor(s) !== world || world.cam.focus !== focus; // the camera is elsewhere by now
      if (moved || world.focusOnAvatar(id) || !--tries) clearInterval(timer);
    }, 500);
    return;
  }
  s.system(`${a.rlv?.hideNames(id) ? "That avatar" : a.nameOf(id)} is no longer nearby.`);
}

/**
 * Keep a list's rows across updates (keyed by `key`): rows are made once by
 * `make(item)` -> { li, update(item) } and only updated after that, so a click
 * on a row's button is never lost to a rebuild.
 */
function syncList(ul, items, key, make, emptyText) {
  ul._rows ??= new Map();
  ul._owner ??= null;
  const rows = ul._rows;
  const seen = new Set();
  const lis = [];
  for (const item of items) {
    const k = key(item);
    seen.add(k);
    let r = rows.get(k);
    if (!r) rows.set(k, (r = make(item)));
    r.update(item);
    lis.push(r.li);
  }
  for (const k of [...rows.keys()]) if (!seen.has(k)) rows.delete(k);
  if (!lis.length) lis.push(emptyItem(emptyText));
  if (lis.length !== ul.children.length || lis.some((li, i) => ul.children[i] !== li)) ul.replaceChildren(...lis);
}

function renderPeople() {
  const s = focused();
  if (!s || settings.sideTab !== "people") return renderQuickInfo();
  const list = $("people-list");
  const a = s.agent;
  if (list._owner !== a) (list._rows = new Map()), (list._owner = a);
  const hidden = s.online && a.rlv?.hideNearby(); // RLV @shownearby
  const people = s.online && !hidden ? nearby(s) : [];
  if (people.length) a.requestNames(people.map((p) => p.id));
  const shownName = (id) => (a.rlv?.hideNames(id) ? anonymName(id) : a.nameOf(id));
  syncList(list, people, (p) => p.id, (p) => {
    const li = document.createElement("li");
    li.classList.add("person");
    li.onclick = (e) => !e.target.closest("button") && toolsFor(s).showProfile(p.id, shownName(p.id));
    li.ondblclick = (e) => !e.target.closest("button") && worldFor(s) && lookAtAvatar(s, p.id);
    const name = Object.assign(document.createElement("span"), { className: "name" });
    const dist = Object.assign(document.createElement("span"), { className: "dist" });
    const cam = button("📷", () => lookAtAvatar(s, p.id));
    cam.title = "Move the camera to them";
    cam.setAttribute("aria-label", cam.title);
    li.append(name, dist, cam, button("IM", () => openIM(s, p.id)), button("Offer TP", () => {
      a.offerTeleport(p.id);
      s.system(`Teleport offer sent to ${a.nameOf(p.id)}`);
    }));
    return {
      li,
      update(q) {
        const own = [...sessions.values()].some((x) => x.online && x.agent?.agentId === q.id);
        setText(name, shownName(q.id) + (own ? " ★" : ""));
        setText(dist, `${Math.round(q.d)} m`);
        li.title = graphics.session === s ? "Click for their profile · double-click to look at them" : "Click for their profile";
      },
    };
  }, !s.online ? "Offline" : hidden ? "Hidden (RLV)" : "Nobody nearby");
  renderQuickInfo();
}

function renderFriends() {
  const s = focused();
  if (!s || settings.sideTab !== "friends") return;
  const a = s.agent;
  const list = $("friends-list");
  if (list._owner !== a) (list._rows = new Map()), (list._owner = a);
  const fr = a && s.online ? [...a.friends.values()].sort((x, y) => y.online - x.online || a.nameOf(x.id).localeCompare(a.nameOf(y.id))) : [];
  syncList(list, fr, (f) => f.id, (f) => {
    const li = document.createElement("li");
    li.classList.add("person");
    li.title = "Click for their profile";
    li.onclick = (e) => !e.target.closest("button") && toolsFor(s).showProfile(f.id, a.nameOf(f.id));
    const dot = Object.assign(document.createElement("span"), { className: "dot" });
    const name = Object.assign(document.createElement("span"), { className: "name" });
    const tp = button("Offer TP", () => a.offerTeleport(f.id));
    li.append(dot, name, button("IM", () => openIM(s, f.id)), tp);
    return {
      li,
      update(g) {
        dot.classList.toggle("on", !!g.online);
        setText(name, a.nameOf(g.id));
        tp.hidden = !g.online;
      },
    };
  }, s.online ? "No friends yet" : "Offline");
}

/**
 * What waits for a choice on the account on screen (script dialogs, permission
 * requests, offers), as cards over the view: there whichever side tab is open,
 * until answered. The newest is on top; all of them are under Notices too.
 */
const DIALOGS_SHOWN = 4;
function renderDialogs() {
  const s = focused();
  const host = $("dialogs");
  const all = s ? s.notices.filter((n) => n.actions.length > 1 || n.input) : [];
  const want = all.slice(-DIALOGS_SHOWN);
  const have = new Map([...host.querySelectorAll("[data-notice]")].map((el) => [el.dataset.notice, el]));
  for (const [id, el] of have) if (!want.some((n) => n.id === id)) el.remove();
  // a new notice is the newest: it goes on top, and the cards already there stay as they are (with what was typed)
  for (const n of want) {
    if (have.has(n.id)) continue;
    const card = noticeCard(s, n);
    card.classList.add("dialog-card");
    card.dataset.notice = n.id;
    host.prepend(card);
  }
  let more = host.querySelector(".dialogs-more");
  if (all.length > want.length) {
    more ??= Object.assign(document.createElement("button"), { className: "dialogs-more", type: "button", onclick: () => showSide("notices") });
    more.textContent = `${all.length - want.length} more under Notices`;
    host.append(more);
  } else more?.remove();
  host.hidden = !all.length;
}

function renderNotices() {
  renderDialogs();
  const s = focused();
  if (!s) return;
  for (const badge of [$("notice-badge"), $("notice-badge-cat")]) {
    badge.hidden = !s.notices.length;
    badge.textContent = s.notices.length;
  }
  if (settings.sideTab !== "notices") return;
  const host = $("notices-list");
  host.replaceChildren();
  if (!s.notices.length) host.append(Object.assign(document.createElement("p"), { className: "muted small", textContent: "Script dialogs, teleport offers and other requests for this account appear here." }));
  else {
    const clear = button("Clear all", () => s.clearNotices());
    clear.title = "Remove every notice without answering any of them";
    const row = Object.assign(document.createElement("div"), { className: "row actions" });
    row.append(Object.assign(document.createElement("span"), { className: "grow" }), clear);
    host.append(row);
  }
  for (const n of [...s.notices].reverse()) host.append(noticeCard(s, n));
}

function noticeCard(s, n, onDone) {
  const el = document.createElement("div");
  el.className = "notice-card";
  const h = document.createElement("h3");
  h.append(Object.assign(document.createElement("span"), { textContent: n.title }), Object.assign(document.createElement("span"), { className: "t", textContent: n.time }));
  const p = Object.assign(document.createElement("p"), { textContent: n.text });
  el.append(h, p);
  let input = null;
  if (n.input) {
    input = Object.assign(document.createElement("input"), { placeholder: "Your answer" });
    el.append(input);
  }
  const acts = document.createElement("div");
  acts.className = "actions";
  n.actions.forEach((act, i) => {
    const b = button(act.label, () => {
      if (act.url && isWebUrl(act.url)) window.open(act.url, "_blank", "noopener,noreferrer");
      s.answerNotice(n.id, i, input?.value);
      onDone?.();
    });
    if (act.primary) b.className = "primary";
    acts.append(b);
  });
  el.append(acts);
  return el;
}

function renderInfo() {
  const s = focused();
  if (!s || settings.sideTab !== "info") return;
  const a = s.agent;
  const rows = [
    ["Account", s.account.username],
    ["Grid", s.account.grid === "custom" ? s.account.loginUri : s.account.grid === "aditi" ? "Second Life Beta" : "Second Life"],
    ["Status", STATE_TEXT[s.state] + (s.statusText ? ` — ${s.statusText}` : "")],
  ];
  if (s.online && a) {
    let objects = 0;
    for (const r of a.regions.values()) objects += r.objects.size;
    const c = a.region?.circuit;
    const hideLoc = a.rlv?.hideLocation();
    rows.push(
      ["Region", hideLoc ? "(hidden by RLV)" : a.region?.name || "…"],
      ["Parcel", hideLoc ? "—" : a.parcel?.name || "—"],
      ["Position", hideLoc ? "—" : (a.position || []).map((v) => v.toFixed(1)).join(", ")],
      ["Balance", s.balance != null ? `L$${s.balance}` : "—"],
      ["Group", a.activeGroup?.name || "—"],
      ["Regions", String(a.regions.size)],
      ["Objects", String(objects)],
      ["Graphics", s.rendered ? `On (${graphics.world?.backendName || "starting"}${graphics.world && !graphics.paused ? ` · ${graphics.world.fps} fps` : ""})` : "Off"],
      ["RLV", a.rlv ? "On" : "Off"],
      ["Draw distance", `${a.drawDistance} m`],
      ["Network", `In ${((a.transport?.bytesIn || 0) / 1048576).toFixed(1)} MB · Out ${((a.transport?.bytesOut || 0) / 1048576).toFixed(1)} MB`],
      ["Packets", `${c?.packetsIn ?? 0} in / ${c?.packetsOut ?? 0} out · ${c?.packetsLost ?? 0} lost`],
      ["Connection", s.stalled ? `No answer for ${Math.round(s.stalled / 1000)} s` : `Answering${c?.rtt != null ? ` · ping ${c.rtt} ms` : ""} · last heard ${Math.max(0, Math.round((Date.now() - (c?.lastHeard || Date.now())) / 1000))} s ago`],
      ["Agent ID", a.agentId],
    );
  }
  kv($("info"), rows);
}

function kv(el, rows) {
  el.replaceChildren();
  for (const [k, v] of rows) el.append(Object.assign(document.createElement("span"), { className: "k", textContent: k }), Object.assign(document.createElement("span"), { className: "v", textContent: v }));
}

function emptyItem(text) {
  return Object.assign(document.createElement("li"), { className: "empty", textContent: text });
}

function button(label, fn) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.onclick = fn;
  return b;
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const linkify = (s) => esc(s).replace(/\b(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');

let scrolledToTab = null;
function renderChatTabs() {
  const s = focused();
  if (!s) return;
  const el = $("chat-tabs");
  el.replaceChildren();
  for (const [id, t] of s.barTabs()) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tab" + (id === s.activeTab ? " active" : "");
    b.dataset.tab = id;
    b.textContent = t.label + (t.typing ? " …" : "");
    const aiState = imAiState(s, id, t);
    if (aiState && ["on", "writing", "handed-over"].includes(aiState.state)) {
      b.append(Object.assign(document.createElement("span"), { className: "ai-mark" + (aiState.state === "handed-over" ? " waiting" : ""), textContent: "AI", title: aiState.state === "handed-over" ? "The AI waits while you answer yourself" : "The AI answers this person" }));
    }
    if (t.unread && id !== s.activeTab) b.append(Object.assign(document.createElement("span"), { className: "badge", textContent: t.unread }));
    if (id !== "local") {
      const x = Object.assign(document.createElement("span"), { className: "tab-close", textContent: "×", title: t.group ? "Close: new messages show on the Groups tab again" : "Close" });
      x.dataset.close = id;
      b.append(x);
    }
    el.append(b);
  }
  // the arrows and the list: shown when there is more than one conversation
  const n = s.barTabs().length;
  const unread = s.barTabs().reduce((sum, [id, t]) => sum + (id !== s.activeTab ? t.unread || 0 : 0), 0);
  for (const id of ["chat-prev", "chat-next", "chat-list"]) $(id).hidden = n < 2;
  $("chat-count").textContent = unread ? `${n} · ${unread} new` : String(n);
  $("chat-list").classList.toggle("unread", unread > 0);
  const key = `${s.id}|${s.activeTab}`;
  if (key !== scrolledToTab) {
    scrolledToTab = key;
    el.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  $("chat-type").hidden = s.activeTab !== "local";
  $("chat-all").closest("label").hidden = s.activeTab !== "local";
  renderImAi();
}

// ---------------------------------------------------------------------------
// The AI in IMs: a bar on top of each one-to-one IM saying what the AI does there, with the
// buttons to stop it or let it answer. Off for one person is kept with the AI settings.
// ---------------------------------------------------------------------------
/** The AI's state for an IM tab: null for nearby chat, group chats and tabs without a person. */
function imAiState(s, tabId, t) {
  if (!tabId.startsWith("im:") || !t?.target || t.group) return null;
  const im = ai.chats.get(s.id)?.im;
  return im ? im.stateFor(t.target) : null;
}

const RESPOND_TO_TEXT = { friends: "only answers friends", listed: "only answers the people listed in its IM settings" };
let imAiTimer = 0;
function renderImAi() {
  const bar = $("im-ai");
  const s = focused();
  const t = s?.tabs.get(s.activeTab);
  const st = s && imAiState(s, s.activeTab, t);
  clearTimeout(imAiTimer);
  if (!st) {
    bar.hidden = true;
    return;
  }
  const chat = ai.chats.get(s.id);
  const name = t.label || "them";
  const first = String(name).split(" ")[0];
  const btn = (label, cls, onclick, title = "") => Object.assign(document.createElement("button"), { type: "button", className: cls, textContent: label, title, onclick });
  const stop = () => btn(`Stop AI for ${first}`, "danger", () => chat.im.setOff(t.target, true, name), `The AI stops answering ${name} right away, also a reply it is writing, and stays off for ${name} until you switch it on here again.`);
  const settingsLink = (label) => btn(label, "link", () => openAiChat("ims", t.target));
  const text = document.createElement("span");
  text.className = "im-ai-text";
  const parts = [];
  let cls = "";
  switch (st.state) {
    case "account-off":
      cls = "off";
      text.textContent = "The AI doesn't answer IMs on this account.";
      parts.push(settingsLink("Set up AI for IMs…"));
      break;
    case "off":
      cls = "off";
      text.textContent = `AI is off for ${name}. You answer yourself.`;
      parts.push(btn(`Let AI answer ${first}`, "primary", () => chat.im.turnOn(t.target, name)));
      break;
    case "writing":
      cls = "on writing";
      text.textContent = `AI is writing to ${name}…`;
      parts.push(stop());
      break;
    case "handed-over": {
      cls = "waiting";
      const mins = Math.max(1, Math.ceil((st.until - Date.now()) / 60_000));
      text.textContent = `You're answering ${name} yourself: the AI waits ${mins} more minute${mins === 1 ? "" : "s"}.`;
      parts.push(btn("Let AI answer now", "", () => chat.im.resume(t.target)), stop());
      imAiTimer = setTimeout(renderImAi, 15_000);
      break;
    }
    case "unreachable":
      cls = "waiting";
      text.textContent = `${name} can't be reached (${st.reason}): the AI answers again when they write.`;
      parts.push(stop());
      break;
    case "not-answered":
      cls = "off";
      text.textContent = `The AI ${RESPOND_TO_TEXT[chat.chat.imRespondTo] || "doesn't answer this person"}.`;
      parts.push(settingsLink("Change…"));
      break;
    default:
      cls = "on";
      text.textContent = `AI answers ${name} for you.`;
      parts.push(stop());
  }
  const dot = Object.assign(document.createElement("span"), { className: "im-ai-dot" });
  bar.className = `im-ai ${cls}`;
  bar.replaceChildren(dot, text, ...parts);
  if (st.state !== "account-off") bar.append(btn("Memory & settings", "link", () => openAiChat("ims", t.target), `What the AI remembers about ${name}, and its IM settings`));
  bar.hidden = false;
}

let shownTab = null;
function renderChatLog(force) {
  const s = focused();
  if (!s) return;
  const key = `${s.id}|${s.activeTab}`;
  if (!force && key === shownTab) return;
  shownTab = key;
  const log = $("chat-log");
  log.replaceChildren();
  for (const l of s.tabs.get(s.activeTab)?.lines || []) appendLine(l, false);
  log.scrollTop = log.scrollHeight;
  s.markSeen(s.activeTab);
}

function appendLine(l, scroll = true) {
  const log = $("chat-log");
  const d = document.createElement("div");
  d.className = `line ${l.cls || ""}`;
  const body = l.emote ? `<span class="who">${esc(l.who)}</span>${linkify(l.text)}` : l.who ? `<span class="who">${esc(l.who)}:</span> ${linkify(l.text)}` : linkify(l.text);
  d.innerHTML = `<span class="t">${l.time}</span>${body}`;
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
  log.append(d);
  while (log.childElementCount > 500) log.firstElementChild.remove();
  if (scroll && atBottom) log.scrollTop = log.scrollHeight;
  const s = focused();
  if (s) s.markSeen(s.activeTab);
}

$("chat-tabs").addEventListener("click", (e) => {
  const s = focused();
  if (!s) return;
  const x = e.target.closest("[data-close]");
  if (x) return s.closeTab(x.dataset.close);
  const b = e.target.closest("[data-tab]");
  if (b) selectChatTab(b.dataset.tab);
});

function selectChatTab(id) {
  const s = focused();
  if (!s || !s.tabs.has(id)) return;
  s.activeTab = id;
  s.markSeen(id);
  renderChatTabs();
  renderChatLog(true);
}
/** The conversation `step` places along (wrapping round). */
function stepChatTab(step) {
  const s = focused();
  if (!s) return;
  const ids = s.barTabs().map(([id]) => id);
  const i = ids.indexOf(s.activeTab);
  selectChatTab(ids[(i + step + ids.length) % ids.length]);
}
$("chat-prev").onclick = () => stepChatTab(-1);
$("chat-next").onclick = () => stepChatTab(1);
// every conversation in a menu, the ones with unread lines first
$("chat-list").onclick = (e) => {
  const s = focused();
  if (!s) return;
  const r = e.currentTarget.getBoundingClientRect();
  const items = s.barTabs().map(([id, t]) => ({
    label: `${id === s.activeTab ? "● " : ""}${t.label}${t.unread && id !== s.activeTab ? `  (${t.unread} new)` : ""}`,
    fn: () => selectChatTab(id),
    unread: id !== s.activeTab && t.unread ? 1 : 0,
  }));
  items.sort((a, b) => b.unread - a.unread);
  const menu = popupMenu(r.right - 220, r.top, "Conversations", items);
  // open upwards: the chat sits at the bottom of the window
  if (menu) menu.style.top = `${Math.max(8, r.top - menu.offsetHeight - 4)}px`;
};
// a mouse wheel scrolls the tab strip sideways
$("chat-tabs").addEventListener("wheel", (e) => {
  const el = e.currentTarget;
  if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  el.scrollLeft += e.deltaY;
  e.preventDefault();
}, { passive: false });

$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const s = focused();
  const text = $("chat-text").value;
  if (!s || !text.trim()) return;
  if (!s.online) return toast("Chat", `${s.label} is not online.`);
  $("chat-text").value = "";
  const type = Number($("chat-type").value);
  if (s.activeTab === "local" && $("chat-all").checked) for (const o of onlineSessions()) o.send("local", text, type);
  else s.send(s.activeTab, text, type);
});

function openGroupChat(s, groupId, name) {
  s.openGroupChat(groupId, name);
  renderChatTabs();
  renderChatLog(true);
  renderGroups();
  $("chat-text").focus();
}

function openIM(s, agentId) {
  s.openIM(agentId, s.agent?.nameOf(agentId));
  renderChatTabs();
  renderChatLog(true);
  $("chat-text").focus();
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------
function toast(title, text, actions = [{ label: "OK" }], timeout = 12000, from = null) {
  const el = document.createElement("div");
  el.className = "toast";
  if (from) el.append(Object.assign(document.createElement("div"), { className: "from", textContent: from }));
  el.append(Object.assign(document.createElement("h3"), { textContent: title }), Object.assign(document.createElement("p"), { textContent: text }));
  const acts = document.createElement("div");
  acts.className = "actions";
  const close = () => el.remove();
  for (const a of actions) {
    const b = button(a.label, () => {
      close();
      a.fn?.();
    });
    if (a.primary) b.className = "primary";
    acts.append(b);
  }
  el.append(acts);
  $("toasts").append(el);
  while ($("toasts").childElementCount > 5) $("toasts").firstElementChild.remove();
  if (timeout) setTimeout(close, timeout);
}

/** A new notice: answer it right in the toast when its account is on screen, else offer to go there. */
function noticeToast(s, n) {
  if (s.id === focusedId) {
    // something to choose (a dialog, a question, an offer) is a card over the view (renderDialogs);
    // a plain message is a toast that leaves by itself and waits under Notices
    if (n.actions.length > 1 || n.input || settings.sideTab === "notices") return;
    const el = document.createElement("div");
    el.className = "toast";
    const card = noticeCard(s, n, () => el.remove());
    card.className = "";
    el.append(card);
    $("toasts").append(el);
    while ($("toasts").childElementCount > 5) $("toasts").firstElementChild.remove();
    setTimeout(() => el.remove(), 30000);
    return;
  }
  toast(n.title, n.text, [
    {
      label: "Show",
      primary: true,
      fn: () => {
        settings.sideTab = "notices";
        focus(s.id);
      },
    },
    { label: "Later" },
  ], 15000, s.label);
}

// ---------------------------------------------------------------------------
// Logging in and out
// ---------------------------------------------------------------------------
function loginSession(s, opts) {
  return s.login(opts).catch((e) => {
    console.error(e);
    toast("Login", e.message, undefined, undefined, s.label);
  });
}

$("session-login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const s = focused();
  if (!s) return;
  const pw = $("lp-password").value;
  if (pw && $("lp-remember").checked) {
    s.account.passHash = hashPassword(pw);
    persistAccounts();
  }
  loginSession(s, { password: pw ? hashPassword(pw) : undefined, mfaToken: $("lp-mfa").value.trim(), agreeToTos: $("lp-tos").checked });
  $("lp-password").value = "";
  $("lp-mfa").value = "";
});
$("lp-cancel").onclick = () => {
  const s = focused();
  if (!s) return;
  s.cancelReconnect();
  s.wantOnline = false;
  dirty.add("status");
  scheduleRender();
};

let loginAllRunning = false;
$("login-all").onclick = async () => {
  if (loginAllRunning) return;
  loginAllRunning = true;
  try {
    // a few seconds apart: login servers don't like a burst
    for (const acc of accounts) {
      const s = sessionFor(acc);
      if (s.online || s.state === "connecting") continue;
      if (!acc.passHash) {
        s.needs = { kind: "password", message: "Enter the password to log in." };
        s.setStatus("input", "Password needed");
        continue;
      }
      loginSession(s);
      await new Promise((r) => setTimeout(r, 3000));
    }
  } finally {
    loginAllRunning = false;
  }
};
$("logout-all").onclick = () => {
  for (const s of sessions.values()) if (s.online || s.reconnectAt) s.logout();
};
window.addEventListener("beforeunload", () => {
  for (const s of sessions.values()) if (s.agent?.status === "online") s.agent.logout();
});

// ---------------------------------------------------------------------------
// Account editor
// ---------------------------------------------------------------------------
let editing = null; // account being edited, or null for a new one
function openAccountDialog(acc = null) {
  editing = acc;
  const a = acc || newAccount();
  $("account-title").textContent = acc ? `Account: ${sessions.get(acc.id)?.label || acc.username}` : "Add account";
  $("acc-username").value = a.username;
  $("acc-password").value = "";
  $("acc-password").placeholder = a.passHash ? "Remembered — type to change" : "Leave empty to be asked at login";
  $("acc-remember").checked = !!a.passHash || !acc;
  $("acc-grid").value = a.grid;
  $("acc-uri").value = a.loginUri;
  $("acc-start").value = a.start;
  $("acc-region").value = a.startRegion;
  $("acc-autologin").checked = !!a.autoLogin;
  $("acc-reconnect").checked = !!a.autoReconnect;
  $("acc-trust").checked = !!a.trustOwnAccounts;
  $("acc-accept-tp").value = a.acceptTeleportsFrom;
  $("acc-accept-inv").checked = !!a.acceptInventory;
  $("acc-rlv").checked = !!a.rlv;
  $("acc-mcp").checked = !!a.mcp;
  syncAccountRows();
  $("account-dialog").showModal();
  $("acc-username").focus();
}
function syncAccountRows() {
  $("acc-uri-row").hidden = $("acc-grid").value !== "custom";
  $("acc-region-row").hidden = $("acc-start").value !== "region";
}
$("acc-grid").onchange = syncAccountRows;
$("acc-start").onchange = syncAccountRows;

$("account-dialog").addEventListener("close", () => {
  if ($("account-dialog").returnValue !== "save") return;
  const isNew = !editing;
  const acc = editing || newAccount();
  const username = $("acc-username").value.trim();
  if (!username) return;
  // a different account on the same entry: forget the old password
  if (!isNew && username.toLowerCase() !== acc.username.toLowerCase()) acc.passHash = "";
  acc.username = username;
  const pw = $("acc-password").value;
  if (!$("acc-remember").checked) acc.passHash = "";
  else if (pw) acc.passHash = hashPassword(pw);
  acc.grid = $("acc-grid").value;
  acc.loginUri = $("acc-uri").value.trim();
  acc.start = $("acc-start").value;
  acc.startRegion = $("acc-region").value.trim();
  acc.autoLogin = $("acc-autologin").checked;
  acc.autoReconnect = $("acc-reconnect").checked;
  acc.trustOwnAccounts = $("acc-trust").checked;
  acc.acceptTeleportsFrom = $("acc-accept-tp").value.trim();
  acc.acceptInventory = $("acc-accept-inv").checked;
  const rlvChanged = !!acc.rlv !== $("acc-rlv").checked;
  acc.rlv = $("acc-rlv").checked;
  if (!isNew && rlvChanged && sessions.get(acc.id)?.online) sessions.get(acc.id).system(`RLV will be ${acc.rlv ? "on" : "off"} from this account's next login.`);
  const mcpChanged = !!acc.mcp !== $("acc-mcp").checked;
  acc.mcp = $("acc-mcp").checked;
  if (isNew) accounts.push(acc);
  persistAccounts();
  const s = sessionFor(acc);
  if (mcpChanged) {
    mcp.sync();
    if (!isNew) s.system(acc.mcp ? "AI agents may use this account now (MCP). Settings → AI agents shows how to connect one." : "AI agents can no longer use this account (MCP is off).");
  }
  // a password typed but not remembered still logs in this once
  if (isNew) {
    focus(acc.id);
    if (pw) loginSession(s, { password: hashPassword(pw) });
  } else {
    dirty.add("all");
    scheduleRender();
  }
});
// Enter saves and closes (not in the big text fields or on a button, which keep their own Enter)
$("account-form").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing || e.shiftKey || ["TEXTAREA", "BUTTON"].includes(e.target.tagName)) return;
  e.preventDefault();
  $("account-form").requestSubmit($("acc-save"));
});
$("acc-cancel").onclick = () => $("account-dialog").close("cancel");

async function removeAccount(acc) {
  if (!acc || !(await confirmBox(`Remove ${sessions.get(acc.id)?.label || acc.username} from this viewer?`, { ok: "Remove" }))) return;
  if (!accounts.includes(acc)) return; // removed meanwhile
  const s = sessions.get(acc.id);
  if (graphics.session === s) graphics.detach();
  s?.logout();
  tools.get(acc.id)?.dispose();
  tools.delete(acc.id);
  sessions.delete(acc.id);
  accounts = accounts.filter((a) => a !== acc);
  persistAccounts();
  mcp.sync();
  ai.forget(acc.id);
  if ($("account-dialog").open && editing === acc) $("account-dialog").close("cancel");
  if (focusedId === acc.id || !sessions.has(focusedId)) focus(accounts[0]?.id || null);
  else {
    dirty.add("all");
    scheduleRender();
  }
}
$("add-account").onclick = () => openAccountDialog();
$("welcome-add").onclick = () => openAccountDialog();
// Windows opened from the toolbar (search, profile, group, AI chat, map,
// shape, sound & media, music) fill the area under the toolbar, right of the account
// list, one at a time; Home closes them to show the 3D view or the view without graphics.
// The build window stays a small window over the 3D view.
function markWorkspace(t) {
  for (const u of [t.searchUI, t.profileUI, t.groupUI]) u?.f.el.classList.add("workspace");
}
for (const n of ["map", "shape", "media", "music"]) $(`panel-${n}`).classList.add("workspace");
// The windows take the centre pane only, so the People / Friends column and the chat stay in view.
function workspaceBox() {
  const c = $("center").getBoundingClientRect();
  if (!c.width || !c.height) return; // no account on screen: keep the last box
  const set = (k, v) => document.documentElement.style.setProperty(k, `${Math.round(v)}px`);
  set("--ws-top", c.top);
  set("--ws-left", c.left);
  set("--ws-right", Math.max(0, innerWidth - c.right));
  set("--ws-bottom", Math.max(0, innerHeight - c.bottom));
}
new ResizeObserver(workspaceBox).observe($("s-top"));
new ResizeObserver(workspaceBox).observe($("main"));
new ResizeObserver(workspaceBox).observe($("center"));
addEventListener("resize", workspaceBox);
// the window that opens last takes the area: the one there before closes
new MutationObserver((records) => {
  for (const r of records) {
    const el = r.target;
    if (!el.classList.contains("workspace")) continue;
    if (el.hidden) {
      if (el.id === "panel-map") worldMap?.hide();
      continue;
    }
    workspaceBox();
    for (const other of document.querySelectorAll(".workspace:not([hidden])")) if (other !== el) other.hidden = true;
  }
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
function goHome() {
  for (const el of document.querySelectorAll(".workspace:not([hidden])")) el.hidden = true;
  worldMap?.hide();
  $("view-host").querySelector("canvas")?.focus();
}
$("home-btn").onclick = goHome;

// The « / » button folds the account list down to a slim rail (and back)
function applySidebar() {
  const hidden = !!settings.sidebarHidden;
  $("app").classList.toggle("sidebar-hidden", hidden);
  const t = $("sidebar-toggle");
  t.textContent = hidden ? "»" : "«";
  t.title = hidden ? "Expand the account list" : "Collapse the account list";
  t.setAttribute("aria-label", t.title);
  t.setAttribute("aria-expanded", String(!hidden));
  dispatchEvent(new Event("resize")); // the 3D view and minimap follow the new width
}
$("sidebar-toggle").onclick = () => {
  settings.sidebarHidden = !settings.sidebarHidden;
  saveSettings();
  applySidebar();
};
// The logo: a blank page instead of an account's page. The logo again (or the account in the list) brings it back.
let returnTo = null;
$("brand-home").onclick = () => {
  if (blankPage && sessions.has(returnTo)) return focus(returnTo);
  for (const el of document.querySelectorAll(".workspace:not([hidden])")) el.hidden = true;
  worldMap?.hide();
  returnTo = focusedId || returnTo;
  blankPage = true;
  focus(null);
};
applySidebar();

// ---------------------------------------------------------------------------
// Session actions
// ---------------------------------------------------------------------------
async function toggleGraphics(s) {
  if (graphics.session === s) {
    graphics.detach();
  } else {
    try {
      await graphics.attach(s);
      graphics.setPaused(s.id !== focusedId);
    } catch (e) {
      toast("3D graphics", e.message);
      graphics.detach();
    }
  }
  dirty.add("all");
  scheduleRender();
}
graphics.onChange = () => {
  // the build window goes with the 3D view
  for (const [id, t] of tools) t.syncBuild(graphics.session?.id === id ? graphics.world : null);
  if (!$("panel-shape").hidden) renderShapePanel();
  dirty.add("all");
  scheduleRender();
};
graphics.hooks = {
  saveSettings,
  onEnvironment: () => renderEnvPicker(),
  setMouselook: (on, opts) => setMouselook(on, { ...opts, session: graphics.session }),
  // the view goes (3D off or moved, logout): a video being recorded ends there and is kept
  beforeTeardown: () => capture?.recording && stopRecording(),
  onAudio: (audio) => {
    // sounds and parcel media belong to the account with the 3D view; parcel music to one account, 3D or not
    $("media-owner").textContent = audio
      ? `Sound and media of ${graphics.session?.label}, the account with 3D graphics. Parcel music can stream for any one account: ♫ Music.`
      : "Sounds and parcel media play for the account with 3D graphics on. Parcel music streams for any one account, 3D or not: ♫ Music.";
    const was = audioSession;
    audioSession = audio ? graphics.session : null;
    if (audio) {
      const s = audioSession;
      // its music now comes from the 3D view: drop a stream it had without one, and keep it going there
      const h = headless.get(s.id);
      if (h) {
        h.dispose();
        headless.delete(s.id);
      }
      const orig = audio.media.onChange;
      audio.media.onChange = (st) => {
        orig(st);
        onMusic(s);
      };
      audio.media.autoPlayMusic = musicId === s.id; // its music plays only when ♫ Music is on for it
      if (musicId === s.id) audio.media.playMusic();
      else if (musicId && audio.media.musicOn()) audio.media.pauseMusic(); // another account is streaming
      onMusic(s);
    } else {
      $("tb-mute").onclick = plainMute;
      $("audio-mute").onchange = plainMute;
      $("media-btn").classList.remove("active");
      // 3D went off: an account that was streaming goes on without it
      if (was && musicId === was.id) {
        const p = musicPlayer(was);
        p ? p.playMusic() : (musicId = null);
      }
      renderMusic();
    }
  },
};
graphics.hooks.onAudio(null);

// ---------------------------------------------------------------------------
// AI agents (MCP): the tools run here, on the accounts with MCP switched on
// (mcp/). The relay or the desktop app carries agents' requests to this page.
// ---------------------------------------------------------------------------
const mcpViewer = {
  sessions: () => accounts.map((a) => sessions.get(a.id)).filter(Boolean),
  graphicsSession: () => graphics.session,
  // the visual parameter table, once the 3D view has loaded the avatar data
  shapeTable: () => graphics.world?.character?.shapes || null,
  async useGraphics(s) {
    if (graphics.session !== s) await toggleGraphics(s);
    for (let i = 0; i < 80 && graphics.session === s && !graphics.world; i++) await new Promise((r) => setTimeout(r, 250));
  },
  capture(s, opts) {
    if (graphics.session !== s || !graphics.world) throw new Error("3D graphics are not drawing for this account");
    return graphics.capture(opts);
  },
  renderState: (s) => (graphics.session === s && graphics.world ? { ...graphics.renderState(), scene: graphics.world.sceneDetail() } : null),
  login: (s) => loginSession(s),
  logout: (s) => s.logout(),
  // the xAI key speech is made with: the account's own AI key, else the default one
  async speechAi(s) {
    const chat = ai.chatFor(s);
    await chat.ready;
    const { apiKey, baseUrl } = ai.aiFor(chat.chat);
    return { apiKey, baseUrl, fetch: aiFetch };
  },
};
const mcp = new McpService({ viewer: mcpViewer, settings, saveSettings, onChange: () => !$("settings-dialog").hidden && $("settings-dialog").open && renderMcp() });

const MCP_STATE = { off: "Off: no account has MCP switched on (Account… → Let AI agents use this account).", starting: "Starting…", on: "On: agents can connect.", error: "" };
function renderMcp() {
  const d = mcp.describe();
  const n = accounts.filter((a) => a.mcp).length;
  $("mcp-state").textContent = d.state === "error" ? d.error : d.state === "on" ? `On for ${n} account${n === 1 ? "" : "s"}: agents can connect.` : MCP_STATE[d.state];
  $("mcp-state").className = `small mcp-${d.state}`;
  $("mcp-url").value = d.url;
  $("mcp-token").value = d.token;
  $("mcp-port-row").hidden = !IS_TAURI;
  $("mcp-port").value = mcp.port;
  $("mcp-last").textContent = d.lastCall ? `Last tool used: ${d.lastCall.tool} at ${new Date(d.lastCall.at).toLocaleTimeString()}` : "";
}
const copy = (text, what) =>
  navigator.clipboard.writeText(text).then(
    () => toast("AI agents", `${what} copied.`, undefined, 3000),
    () => toast("AI agents", `Could not copy: select the text and copy it by hand.\n\n${text}`),
  );
$("mcp-token-show").onclick = () => {
  const t = $("mcp-token");
  t.type = t.type === "password" ? "text" : "password";
  $("mcp-token-show").textContent = t.type === "password" ? "Show" : "Hide";
};
// The setup guide: a new tab in the browser; the app's WebView may not open
// one, so there it goes to the Downloads folder like other saved files.
$("mcp-guide").href = mcpGuidePdf;
$("mcp-guide").onclick = (e) => {
  if (!IS_TAURI) return;
  e.preventDefault();
  fetch(mcpGuidePdf)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((b) => saveFile("Jitteron Multiviewer - VS Code and Claude.pdf", new Uint8Array(b), "application/pdf"))
    .then((where) => toast("AI agents", `The setup guide: ${where}.`, undefined, 6000), (err) => toast("AI agents", `Could not save the guide: ${err.message}`));
};
$("mcp-copy-token").onclick = () => copy(mcp.token, "The token");
$("mcp-copy-cc").onclick = () => copy(mcp.describe().claudeCode, "The Claude Code command");
$("mcp-copy-json").onclick = () => copy(mcp.describe().json, "The MCP configuration");
$("mcp-new-token").onclick = async () => {
  if (!(await confirmBox("Make a new token? Agents connected with the old one stop working until they get the new one.", { ok: "New token" }))) return;
  await mcp.newToken();
  renderMcp();
};
$("mcp-port").onchange = async () => {
  const p = Number($("mcp-port").value);
  settings.mcpPort = p >= 1024 && p <= 65535 ? p : MCP_DEFAULT_PORT;
  saveSettings();
  await mcp.restart();
  renderMcp();
};
mcp.sync();

// Tool windows of the account on screen
const needOnline = (s, what) => {
  if (s?.online) return true;
  toast(what, s ? `${s.label} is not online.` : "Select an account first.");
  return false;
};
$("ai-btn").onclick = () => openAiChat();
// Favorites: the landmarks in the account's Favorites folder, as a dropdown; one click teleports
let favsWasOpen = false; // the menu closes itself on pointerdown, before the button's click
$("fav-btn").onpointerdown = () => (favsWasOpen = !!document.querySelector(".menu.popup.favs"));
$("fav-btn").onclick = async () => {
  if (favsWasOpen) return (favsWasOpen = false); // a second click closes it
  const s = focused();
  if (!needOnline(s, "Favorites")) return;
  const btn = $("fav-btn");
  const inv = s.agent.inventory;
  let favs;
  try {
    favs = await inv.favorites();
  } catch (e) {
    return toast("Favorites", e.message);
  }
  if (focused() !== s) return;
  const items = favs.length
    ? favs.map((f) => ({ label: f.name, fn: () => inv.teleportToLandmark(f.item) }))
    : [{ label: "No landmarks in your Favorites folder", disabled: true, fn() {} }];
  const r = btn.getBoundingClientRect();
  const menu = popupMenu(r.left, r.bottom + 4, "Teleport to a favourite", items);
  menu.classList.add("favs");
};
$("search-btn").onclick = () => {
  const s = focused();
  if (needOnline(s, "Search")) tools.get(s.id)?.searchUI?.toggle();
};
/** Ctrl+B: the Build tab, or back to the tab before it. */
function toggleBuild() {
  const s = focused();
  if (!needOnline(s, "Build")) return;
  if (settings.sideTab === "build") return showSide(settings.lastSideTab?.social || "people");
  showSide("build");
}
$("stand-btn").onclick = () => focused()?.agent?.stand();
$("stop-fly-btn").onclick = () => focused()?.agent?.setFlying(false);

// ---------------------------------------------------------------------------
// Panels over the view: world map, shape, AO, sound & media
// ---------------------------------------------------------------------------
const PANELS = ["map", "shape", "media", "music"];
let worldMap = null; let worldMap3d = null; // the flat map, and its 3D view while "3D Map" is on
document.querySelectorAll("#s-tools [data-panel]").forEach((b) => b.addEventListener("click", () => togglePanel(b.dataset.panel)));
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => {
  $(`panel-${b.dataset.close}`).hidden = true;
  if (b.dataset.close === "map") worldMap?.hide();
}));

function closePanels() {
  for (const n of PANELS) $(`panel-${n}`).hidden = true;
  worldMap?.hide();
}

function togglePanel(name) {
  const s = focused();
  const p = $(`panel-${name}`);
  const show = p.hidden;
  if (show && name === "map" && s?.agent?.rlv && !s.agent.rlv.canSeeWorldMap()) return toast("World map", "The world map is hidden at the moment (RLV).");
  closePanels();
  p.hidden = !show;
  if (show) refreshPanels();
}

/** The open panel shows the account on screen. */
function refreshPanels() {
  const s = focused();
  if (!$("panel-map").hidden) {
    if (!s?.online) return closePanels();
    ensureWorldMap(s);
    worldMap.show();
    syncMap3d();
  } else {
    worldMap?.hide();
    worldMap3d?.hide();
  }
  if (!$("panel-shape").hidden) renderShapePanel();
  if (!$("panel-ao").hidden) renderAO();
  renderMusicUI();
}

/** One world map at a time, for the account on screen (on a fresh canvas, so no old listeners remain). */
function ensureWorldMap(s) {
  if (worldMap?.agent === s.agent) return;
  worldMap?.hide();
  worldMap?.offBlocks?.();
  dropMap3d();
  const old = $("worldmap");
  const canvas = old.cloneNode(false);
  old.replaceWith(canvas);
  worldMap = new WorldMap({
    canvas,
    status: $("worldmap-status"),
    agent: s.agent,
    onTeleport: (name, x, y) => {
      // z 0: the region puts arrivals below the ground on top of it
      s.agent.teleportTo(name, x, y, 0).catch((e) => toast("Teleport", e.message, undefined, undefined, s.label));
      closePanels();
    },
  });
  worldMap.agent = s.agent;
}
$("map-home").onclick = () => {
  worldMap?.recentre();
  worldMap3d?.recentre();
};

// "3D Map": the same map seen from an angle (ui/worldmap3d.js, loaded when first asked for)
function dropMap3d() {
  if (!worldMap3d) return;
  worldMap3d.dispose();
  worldMap3d = null;
  const old = $("worldmap3d"); // a fresh canvas: the old one's WebGL context is gone
  const canvas = old.cloneNode(false);
  canvas.hidden = true;
  old.replaceWith(canvas);
}
/** Show the flat map or the 3D one, as the 3D Map button says. */
async function syncMap3d() {
  const map = worldMap;
  const on = !!settings.map3d && !!map;
  $("map-3d").classList.toggle("active", on);
  $("map-3d").setAttribute("aria-pressed", String(on));
  if (worldMap3d && worldMap3d.map !== map) dropMap3d(); // another account's
  if (!on) {
    if (worldMap3d?.visible && map) [map.cx, map.cy] = worldMap3d.centre(); // the flat map goes on where this one was
    worldMap3d?.hide();
    $("worldmap3d").hidden = true;
    $("worldmap").hidden = false;
    map?.draw();
    return;
  }
  const fromFlat = !$("worldmap").hidden;
  if (!worldMap3d) {
    try {
      const { WorldMap3D } = await import("./ui/worldmap3d.js");
      if (worldMap !== map || !settings.map3d || $("panel-map").hidden) return;
      if (!worldMap3d) {
        $("worldmap").hidden = true;
        $("worldmap3d").hidden = false;
        worldMap3d = new WorldMap3D({ canvas: $("worldmap3d"), status: $("worldmap-status"), agent: map.agent, map, onTeleport: map.onTeleport });
      }
    } catch (e) {
      console.warn("[map] no 3D map", e);
      dropMap3d();
      settings.map3d = false;
      saveSettings();
      toast("3D Map", `The 3D map could not start: ${e.message}`);
      return syncMap3d();
    }
  }
  if (fromFlat && map.cx !== null) worldMap3d.setCentre(map.cx, map.cy); // it goes on where the flat map was
  $("worldmap").hidden = true;
  $("worldmap3d").hidden = false;
  worldMap3d.show();
}
$("map-3d").onclick = () => {
  settings.map3d = !settings.map3d;
  saveSettings();
  syncMap3d();
};

// Animation overrider (Firestorm AO sets from #Firestorm/#AO), for the account on screen
const aoWired = new WeakSet();
function wireAO(s, agent) {
  const ao = agent.ao;
  if (!ao || aoWired.has(agent)) return;
  aoWired.add(agent);
  ao.onChange(() => {
    if (s.id === focusedId) renderAO();
    worldFor(s)?.applyAnimations(agent.agentId); // the overridden default motions stop playing locally
  });
}
const focusedAO = () => (focused()?.online ? focused().agent.ao : null);
$("ao-enabled").onchange = (e) => focusedAO()?.enable(e.target.checked);
$("ao-stands").onchange = (e) => focusedAO()?.enableStands(e.target.checked);
$("ao-set").onchange = (e) => focusedAO()?.selectSet(e.target.value);
$("ao-sit").onchange = (e) => focusedAO()?.setOption("sitOverride", e.target.checked);
$("ao-smart").onchange = (e) => focusedAO()?.setOption("smart", e.target.checked);
$("ao-dm").onchange = (e) => focusedAO()?.setOption("dmStand", e.target.checked);
$("ao-prev").onclick = () => focusedAO()?.cycle("previous");
$("ao-next").onclick = () => focusedAO()?.cycle("next");
$("ao-reload").onclick = () => focusedAO()?.load(true).catch((e) => toast("AO", e.message));

function renderAO() {
  const ao = focusedAO();
  sideTabButton("ao").classList.toggle("on", !!(ao?.enabled && ao.current));
  if (!ao || $("panel-ao").hidden) return;
  const set = ao.current;
  $("ao-enabled").checked = ao.enabled;
  $("ao-stands").checked = ao.standsEnabled;
  const sel = $("ao-set");
  const names = ao.sets.map((x) => x.name);
  if (sel.dataset.names !== names.join("|")) {
    sel.dataset.names = names.join("|");
    sel.replaceChildren(...names.map((n) => Object.assign(document.createElement("option"), { value: n, textContent: n })));
  }
  sel.value = set?.name || "";
  sel.disabled = !ao.sets.length;
  for (const [id, key] of [["ao-sit", "sitOverride"], ["ao-smart", "smart"], ["ao-dm", "dmStand"]]) {
    $(id).checked = !!set?.[key];
    $(id).disabled = !set;
  }
  const st = ao.status();
  $("ao-status").textContent = !ao.loaded
    ? "Loading #Firestorm/#AO…"
    : !ao.folderId
      ? "No #Firestorm/#AO folder in this account's inventory. Make AO sets in Firestorm, or create the folders by hand."
      : !ao.sets.length
        ? "#Firestorm/#AO has no sets."
        : !ao.enabled
          ? "Off."
          : st.state
            ? `${st.state}: ${st.animation || "default animation"}${st.steps > 1 ? ` (${st.steps} in this state)` : ""}`
            : "Waiting for the avatar's next motion.";
  $("ao-prev").disabled = $("ao-next").disabled = !(ao.enabled && st.steps > 1);
}

// Shape sliders: a local preview of the avatar's visual parameters (needs the 3D view)
const SHAPE_GROUPS = ["body", "head", "eyes", "ears", "nose", "mouth", "chin", "torso", "legs"];
let shapeBytes = null; // current preview bytes (transmitted order)

function serverShapeBytes(world, agent) {
  const table = world.character.shapes;
  const app = agent.appearances?.get(agent.agentId);
  if (app?.params?.length) return Uint8Array.from(app.params);
  return Uint8Array.from(table.transmitted.map((id) => {
    const d = table.byId.get(id)[0];
    return Math.round(((d.def - d.min) / (d.max - d.min)) * 255);
  }));
}

function renderShapePanel() {
  const s = focused();
  const agent = s?.online ? s.agent : null;
  const world = worldFor(s);
  const table = world?.character.shapes;
  const host = $("shape-groups");
  syncHideSystem();
  $("shape-controls").hidden = !table;
  if (!agent) return (host.textContent = "");
  if (!world) {
    host.textContent = "The shape sliders preview on the 3D avatar: turn 3D graphics on for this account to use them. Hiding the system avatar works without it.";
    return;
  }
  if (!table) {
    host.textContent = "Avatar data is still loading…";
    return;
  }
  if (!shapeBytes) shapeBytes = serverShapeBytes(world, agent);
  const index = new Map(table.transmitted.map((id, i) => [id, i]));
  const sliders = [];
  for (const [id, defs] of table.byId) {
    const d = defs.find((x) => x.ui) || null;
    if (d && defs[0].group === 0 && index.has(id)) sliders.push(d);
  }
  host.replaceChildren();
  for (const g of SHAPE_GROUPS) {
    const items = sliders.filter((d) => d.ui.group === g).sort((a, b) => a.ui.order - b.ui.order);
    if (!items.length) continue;
    const det = document.createElement("details");
    if (g === "body") det.open = true;
    det.append(Object.assign(document.createElement("summary"), { textContent: g[0].toUpperCase() + g.slice(1) }));
    for (const d of items) {
      const i = index.get(d.id);
      const lab = document.createElement("label");
      lab.className = "slider";
      lab.innerHTML = `<span></span><output></output><input type="range" min="0" max="255" step="1"><span class="ends"><span></span><span></span></span>`;
      lab.querySelector("span").textContent = d.ui.label;
      const ends = lab.querySelectorAll(".ends span");
      ends[0].textContent = d.ui.lo;
      ends[1].textContent = d.ui.hi;
      const input = lab.querySelector("input");
      const out = lab.querySelector("output");
      input.value = shapeBytes[i];
      out.textContent = Math.round((shapeBytes[i] / 255) * 100);
      input.oninput = () => {
        shapeBytes[i] = Number(input.value);
        out.textContent = Math.round((shapeBytes[i] / 255) * 100);
        scheduleShape();
      };
      det.append(lab);
    }
    host.append(det);
  }
  const male = index.get(80);
  $("shape-male").checked = male !== undefined && shapeBytes[male] > 127;
  $("shape-male").onchange = () => {
    if (male === undefined) return;
    shapeBytes[male] = $("shape-male").checked ? 255 : 0;
    scheduleShape();
  };
}

let shapeTimer = null;
function scheduleShape() {
  if (shapeTimer) return;
  shapeTimer = requestAnimationFrame(() => {
    shapeTimer = null;
    const s = focused();
    if (s?.agent && shapeBytes) worldFor(s)?.previewShape(s.agent.agentId, shapeBytes);
  });
}

// Hide the classic avatar under mesh bodies (wears / takes off a full-body alpha)
function syncHideSystem() {
  const box = $("shape-hide-system");
  const s = focused();
  box.disabled = !s?.online || box.dataset.busy === "1";
  if (box.dataset.busy !== "1") box.checked = !!(s?.online && systemAvatarHidden(s.agent));
}
$("shape-hide-system").onchange = async () => {
  const box = $("shape-hide-system");
  const s = focused();
  if (!s?.online) return;
  const hide = box.checked;
  box.dataset.busy = "1";
  box.disabled = true;
  try {
    await setSystemAvatarHidden(s.agent, hide);
  } catch (e) {
    box.checked = !hide;
    toast("System avatar", `Couldn't ${hide ? "hide" : "show"} the system avatar: ${e.message}`, undefined, undefined, s.label);
  } finally {
    box.dataset.busy = "";
    syncHideSystem();
  }
};
$("shape-reset").onclick = () => {
  const s = focused();
  const world = worldFor(s);
  if (!world?.character.shapes || !s.agent) return;
  shapeBytes = serverShapeBytes(world, s.agent);
  world.previewShape(s.agent.agentId, shapeBytes);
  renderShapePanel();
};

// Sound & media: the panel and the toolbar buttons are driven by ui/media-ui.js for
// the account with the 3D view; without one, ♫ Music is off and 🔊 still mutes.
function plainMute() {
  settings.audioMuted = !settings.audioMuted;
  showMute();
  saveSettings();
}
function showMute() {
  $("audio-mute").checked = !!settings.audioMuted;
  $("tb-mute").textContent = settings.audioMuted ? "🔇" : "🔊";
  $("tb-mute").classList.toggle("active", !!settings.audioMuted);
}
$("tb-mute").onclick = plainMute;
$("audio-mute").onchange = plainMute;
showMute();

// Parcel music: one account streams at a time, with or without 3D. The account with
// the 3D view plays it through its sound setup (ui/media-ui.js), any other through a
// small player of its own (multi/music.js). ♫ Music works on the account on screen;
// starting it there stops the one streaming before. The sidebar marks the streamer.
const musicVolumes = () => ({ music: settings.musicVolume ?? 0.5, muted: !!settings.audioMuted });
/** The account's music player, if it has one now. */
function musicOf(s) {
  if (!s) return null;
  if (audioSession === s && graphics.audio) return graphics.audio.media;
  const h = headless.get(s.id);
  return h && h.agent === s.agent ? h.media : null;
}
/** …made when needed: only for an account that is online. */
function musicPlayer(s) {
  const have = musicOf(s);
  if (have || !s?.online || !s.agent) return have;
  headless.get(s.id)?.dispose();
  const h = new HeadlessMusic(s.agent, { volumes: musicVolumes, onChange: () => onMusic(s) });
  headless.set(s.id, h);
  return h.media;
}
function dropMusic(s) {
  headless.get(s.id)?.dispose();
  headless.delete(s.id);
  if (musicId === s.id) musicId = null;
  renderMusic();
}
/** A player started, stopped or failed: keep to one stream, and show who streams. */
function onMusic(s) {
  const p = musicOf(s);
  if (p?.musicOn() && musicId !== s.id) {
    const before = sessions.get(musicId);
    musicId = s.id;
    const q = musicOf(before);
    if (q?.musicOn()) q.pauseMusic();
  } else if (musicId === s.id && (!p || !p.music.wanted)) musicId = null;
  // music never starts by itself: only the account ♫ Music is on for follows its parcels' music
  for (const [id, h] of headless) h.media.autoPlayMusic = id === musicId;
  if (graphics.audio && audioSession) graphics.audio.media.autoPlayMusic = audioSession.id === musicId;
  renderMusic();
}
function toggleMusic() {
  const s = focused();
  const p = musicPlayer(s);
  if (!p) return;
  if (p.musicOn()) p.pauseMusic();
  else {
    musicId = s.id; // asked for: wins over the account streaming before
    for (const o of sessions.values()) if (o !== s && musicOf(o)?.musicOn()) musicOf(o).pauseMusic();
    p.autoPlayMusic = true;
    p.playMusic();
  }
  onMusic(s);
}
function syncMusicVolumes() {
  for (const h of headless.values()) h.applyVolumes(musicVolumes());
  renderMusic();
}
function renderMusic() {
  dirty.add("accounts");
  scheduleRender();
  renderMusicUI();
}
function renderMusicUI() {
  const s = focused();
  const p = musicPlayer(s); // a player that waits to be asked: the toggle needs to know the parcel's stream
  const m = p?.state().music || { url: "", playing: false, error: "", starting: false };
  const on = !!p?.musicOn();
  // ♫ Music plays / stops; its ▾ opens the dialog
  const tb = $("tb-music");
  tb.disabled = !s?.online || (!m.url && !on);
  tb.classList.toggle("active", on);
  tb.classList.toggle("error", !!m.error && !m.playing);
  tb.setAttribute("aria-pressed", String(on));
  tb.textContent = m.playing ? "♫ Playing" : on ? "♫ Connecting…" : "♫ Music";
  const other = musicId && musicId !== s?.id ? sessions.get(musicId) : null;
  tb.title = !s?.online
    ? "Parcel music: log this account in first"
    : !m.url && !on
      ? "No music on this parcel"
      : m.error
        ? `Parcel music: ${m.error} (click to try again)`
        : on
          ? "Stop the parcel music"
          : other
            ? `Play the parcel music here (${other.label} is streaming now: this stops it)`
            : "Play the parcel music";
  const more = $("tb-music-more");
  more.disabled = !s?.online;
  more.classList.toggle("active", !$("panel-music").hidden);
  $("music-title").textContent = s ? `Parcel music — ${s.label}` : "Parcel music";
  if ($("md-url").value !== m.url) $("md-url").value = m.url;
  $("md-copy").disabled = !m.url;
  $("md-play").disabled = !m.url;
  $("md-play").textContent = on ? "Stop" : "Start";
  $("md-play").classList.toggle("primary", !on);
  const status = $("md-status");
  status.textContent = !s?.online
    ? "This account is not online."
    : !m.url
      ? "No music on this parcel"
      : m.playing
        ? "Playing"
        : m.error || (m.starting ? "Connecting to the station…" : other ? `Stopped. ${other.label} is streaming now: Start switches to this account.` : "Stopped");
  status.classList.toggle("error", !!m.error && !m.playing);
  status.classList.toggle("playing", m.playing);
  const open = $("md-open");
  open.hidden = !/^https?:/i.test(m.url);
  if (!open.hidden) open.href = m.url;
  open.title = "Play the stream in a browser tab (works for plain-HTTP stations too)";
  $("md-vol").value = String(Math.round((settings.musicVolume ?? 0.5) * 100));
  $("md-vol-val").textContent = pctText(settings.musicVolume ?? 0.5);
}
$("tb-music").onclick = () => {
  if (!needOnline(focused(), "Parcel music")) return;
  toggleMusic();
};
$("tb-music-more").onclick = () => {
  if (!needOnline(focused(), "Parcel music")) return;
  togglePanel("music");
  renderMusic();
};
$("md-play").onclick = toggleMusic;
$("md-vol").oninput = () => {
  settings.musicVolume = Number($("md-vol").value) / 100;
  graphics.audio?.media.setVolumes({ music: settings.musicVolume });
  // the Sound & Media panel's slider says the same
  $("music-vol").value = $("md-vol").value;
  $("music-vol-val").textContent = pctText(settings.musicVolume);
  syncMusicVolumes();
  saveSettings();
};
$("music-vol").addEventListener("input", () => queueMicrotask(syncMusicVolumes));
$("tb-mute").addEventListener("click", () => queueMicrotask(syncMusicVolumes));
$("audio-mute").addEventListener("change", () => queueMicrotask(syncMusicVolumes));
$("md-url").onfocus = () => $("md-url").select();
let copiedTimer = 0;
$("md-copy").onclick = async () => {
  const url = $("md-url").value;
  if (!url) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(url);
    ok = true;
  } catch {
    // no clipboard permission (e.g. plain HTTP): select it and copy the old way
    $("md-url").select();
    try {
      ok = document.execCommand("copy");
    } catch {}
  }
  $("md-copy").textContent = ok ? "Copied" : "Select + Ctrl+C";
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => ($("md-copy").textContent = "Copy"), 1800);
};
$("gfx-btn").onclick = () => focused() && toggleGraphics(focused());
$("bring-btn").onclick = () => {
  const s = focused();
  const a = s?.agent;
  if (!s?.online || !a.region) return;
  const p = a.position;
  const others = onlineSessions().filter((o) => o !== s);
  for (const o of others) {
    o.agent.teleportTo(a.region.name, p[0], p[1], p[2]).catch((e) => o.system(`Teleport failed: ${e.message}`));
  }
  s.system(`Teleporting ${others.length} account${others.length === 1 ? "" : "s"} to ${a.region.name}`);
};

// Teleport dialog
$("sethome-btn").onclick = () => {
  const s = focused();
  if (!s?.online || !s.agent.region) return;
  s.agent.setHome();
  s.system(`Asked to set home to here (${placeText(s) || s.agent.region.name}).`);
};
const tpTargets = () => ($("tp-all").checked ? onlineSessions() : [focused()].filter((s) => s?.online));
$("tp-home").onclick = () => {
  for (const s of tpTargets()) s.agent.teleportHome();
};
$("tp-form").addEventListener("submit", (e) => {
  e.preventDefault();
  let region = $("tp-region").value.trim();
  let x = Number($("tp-x").value) || 128, y = Number($("tp-y").value) || 128, z = Number($("tp-z").value) || 30;
  const slurl = $("tp-slurl").value.trim();
  if (slurl) {
    const m = slurl.match(/(?:secondlife:\/\/|\/secondlife\/)([^/]+)(?:\/(\d+))?(?:\/(\d+))?(?:\/(\d+))?/i);
    if (m) {
      region = decodeURIComponent(m[1].replace(/\+/g, " "));
      x = Number(m[2] ?? 128);
      y = Number(m[3] ?? 128);
      z = Number(m[4] ?? 30);
    }
  }
  if (!region) return;
  for (const s of tpTargets()) s.agent.teleportTo(region, x, y, z).catch((e) => s.system(`Teleport failed: ${e.message}`));
});

// Side tabs
$("side-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-side]");
  if (b) showSide(b.dataset.side);
});
// a group of tabs opens on the tab last used in it
$("side-cats").addEventListener("click", (e) => {
  const b = e.target.closest("[data-cat]");
  if (!b) return;
  const first = $("side-tabs").querySelector(`[data-cat="${b.dataset.cat}"]`).dataset.side;
  showSide(settings.lastSideTab?.[b.dataset.cat] || first);
});

// ---------------------------------------------------------------------------
// Chat logs: every account's chats saved as text files (one global setting),
// and the history window that browses and searches them (chatlog/, ui/chat-history.js)
// ---------------------------------------------------------------------------
const chatLog = new ChatLogger({
  settings,
  saveSettings,
  onChange: () => {
    if ($("settings-dialog").open) renderChatLogSettings();
    if (chatHistory?.f.open) chatHistory.renderWhere();
    if (gallery?.f.open) gallery.refresh();
  },
});
const chatHistory = new ChatHistoryUI({ logger: chatLog, openSettings: () => openSettingsAt("chats"), toast: (t, x) => toast(t, x) });
$("chat-history-btn").onclick = () => chatHistory.toggle();
$("cl-history").onclick = () => {
  $("settings-dialog").close();
  chatHistory.show();
};

// ---------------------------------------------------------------------------
// Gallery: pictures and videos of the 3D view, kept in the accounts' folders
// with the chat logs (gallery/, ui/gallery.js)
// ---------------------------------------------------------------------------
capture = new Capture({
  graphics,
  logger: chatLog,
  settings,
  saveSettings,
  onChange: () => renderCapture(),
  onSaved: ({ kind, where }) => {
    toast(kind === "video" ? "Video saved" : "Picture saved", where, [{ label: "OK" }, { label: "Open gallery", fn: () => gallery.show() }], 5000);
    gallery.added();
  },
});
gallery = new GalleryUI({ logger: chatLog, capture, openSettings: () => openSettingsAt("chats"), toast: (t, x) => toast(t, x) });
let recTimer = null;
/** The picture and record buttons on the view: there while this account has the 3D view, the stop button while recording. */
function renderCapture() {
  if (!capture) return;
  const s = focused();
  const here = !!s && graphics.session === s && graphics.active;
  const recording = capture.recording;
  $("shot-btn").hidden = !here;
  const rec = $("rec-btn");
  rec.hidden = !(recording || (here && capture.canRecord));
  rec.classList.toggle("recording", recording);
  rec.setAttribute("aria-pressed", String(recording));
  rec.textContent = recording ? `⏹ ${clock(capture.elapsed)}` : "⏺";
  rec.title = recording
    ? `Stop recording${here ? "" : ` the 3D view of ${graphics.session?.label}`} and save the video (Ctrl+Shift+R)`
    : "Record a video of the 3D view, saved in the gallery (Ctrl+Shift+R)";
  if (recording && !recTimer) recTimer = setInterval(renderCapture, 500);
  else if (!recording && recTimer) recTimer = void clearInterval(recTimer);
}
function takePicture() {
  if (!worldFor(focused())) return false;
  capture.picture().catch((e) => toast("Picture", e.message || String(e)));
}
function stopRecording() {
  capture.stop().then((where) => where === null && toast("Video", "Nothing was recorded: the 3D view drew no frames."), (e) => toast("Video", e.message || String(e)));
}
function toggleRecording() {
  if (capture.recording) return void stopRecording();
  if (!worldFor(focused())) return false;
  try {
    capture.start();
  } catch (e) {
    toast("Video", e.message || String(e));
  }
}
/** The mark on the view that says whether the scene is fully rendered, or how much is still loading. */
function renderSceneState() {
  const el = $("render-state");
  const s = focused();
  const st = s && graphics.session === s ? graphics.renderState() : null;
  el.hidden = !st;
  if (!st) return;
  el.classList.toggle("done", st.rendered);
  const text = st.rendered ? "✓ Rendered" : st.loading ? `Loading ${st.loading}…` : "Loading…";
  if (el.textContent !== text) el.textContent = text;
  el.title = st.rendered
    ? "The scene is fully rendered: every texture, mesh and material in view has loaded."
    : `The scene is still loading${st.loading ? `: ${st.loading} textures, meshes or materials to go` : ""}.`;
}
setInterval(renderSceneState, 400);
$("shot-btn").onclick = () => takePicture();
$("rec-btn").onclick = () => toggleRecording();
$("gallery-btn").onclick = () => gallery.toggle();
$("cl-gallery").onclick = () => {
  $("settings-dialog").close();
  gallery.show();
};

function openSettingsAt(tab) {
  if (!$("settings-dialog").open) $("settings-btn").click();
  document.querySelector(`#settings-dialog .dlg-tabs [data-tab="${tab}"]`)?.click();
}

async function renderChatLogSettings() {
  const c = chatLog.config;
  $("cl-enabled").checked = c.enabled;
  for (const k of ["nearby", "ims", "groups", "system", "daily"]) {
    $(`cl-${k}`).checked = !!c[k];
    $(`cl-${k}`).disabled = !c.enabled;
  }
  $("cl-desktop").hidden = !IS_TAURI;
  $("cl-browser").hidden = IS_TAURI;
  const store = await chatLog.store().catch(() => null);
  if (IS_TAURI) {
    $("cl-path").placeholder = chatLog.defaultDir || "Documents/Jitteron Multiviewer/Chat logs";
    if (document.activeElement !== $("cl-path")) $("cl-path").value = c.path || chatLog.defaultDir;
  } else {
    const folderOk = canPickFolder();
    $("cl-in-browser").checked = c.where !== "folder";
    $("cl-in-folder").checked = c.where === "folder";
    $("cl-in-folder").disabled = $("cl-pick").disabled = !folderOk;
    $("cl-folder-name").textContent = store?.kind === "folder" ? store.root.name : "none chosen";
    $("cl-access").hidden = !(c.where === "folder" && chatLog.needsAccess);
    $("cl-browser-note").textContent = folderOk
      ? "A folder keeps the logs as plain text files you can open anywhere. After the browser restarts it asks again before writing there; lines wait in the browser until then."
      : "This browser can't write to a folder of your choice (Chrome and Edge can). The logs stay in the browser: download them from Chat history.";
  }
  $("cl-status").textContent = chatLog.lastError ? `Could not save: ${chatLog.lastError}` : store ? `${c.enabled ? "Saving to" : "Not saving. Saved chats are in"} ${store.describe()}.` : "";
  $("cl-status").classList.toggle("error", !!chatLog.lastError);
}
$("cl-enabled").onchange = () => {
  chatLog.update({ enabled: $("cl-enabled").checked });
  renderChatLogSettings();
};
for (const k of ["nearby", "ims", "groups", "system", "daily"]) $(`cl-${k}`).onchange = () => chatLog.update({ [k]: $(`cl-${k}`).checked });
$("cl-path").onchange = () => {
  const p = $("cl-path").value.trim();
  chatLog.update({ path: p === chatLog.defaultDir ? "" : p });
  renderChatLogSettings();
};
$("cl-default").onclick = () => {
  chatLog.update({ path: "" });
  renderChatLogSettings();
};
$("cl-open").onclick = async () => {
  const s = await chatLog.store();
  s.reveal?.().catch((e) => toast("Chat logs", e.message || String(e)));
};
$("cl-in-browser").onchange = () => chatLog.update({ where: "browser" });
$("cl-in-folder").onchange = async () => {
  // the folder picked before, or a new one (the change is a click, so the browser may ask)
  try {
    if (await savedFolder.get()) {
      chatLog.update({ where: "folder" });
      await chatLog.regainAccess();
    } else await chatLog.pickFolder();
  } catch (e) {
    if (e?.name !== "AbortError") toast("Chat logs", e.message || String(e));
  }
  renderChatLogSettings();
};
$("cl-pick").onclick = () => chatLog.pickFolder().catch((e) => e?.name !== "AbortError" && toast("Chat logs", e.message || String(e)));
$("cl-access").onclick = () => chatLog.regainAccess();
$("settings-dialog").addEventListener("close", () => chatLog.flush());

// Settings → AI chat: the AI chat settings every account uses unless it has
// its own (key, model: in its AI chat window), and the usage of them all
const aiShared = new SharedSettingsView(ai, { toast: (title, text) => toast(title, text, [{ label: "OK" }], 6000) });
const aiUsage = new UsageView(ai, { scopes: () => [["", "All accounts"], ...usageAccounts(ai)] });
$("ai-shared-settings").append(aiShared.el);
$("ai-usage-settings").append(aiUsage.el);
const aiTabShown = () => $("settings-dialog").open && !document.querySelector('#settings-dialog .dlg-page[data-tab="ai"]').hidden;
function renderAiSettings() {
  aiShared.render();
  aiUsage.render();
}
ai.on("change", () => aiTabShown() && aiShared.render());
ai.on("usage", () => aiTabShown() && aiUsage.render());

// ---------------------------------------------------------------------------
// Settings dialog
// ---------------------------------------------------------------------------
// tabs in a dialog: a .dlg-tabs bar of [data-tab] buttons over .dlg-page sections with the same data-tab
for (const bar of document.querySelectorAll(".dlg-tabs")) {
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    for (const x of bar.querySelectorAll("[data-tab]")) {
      x.classList.toggle("active", x === b);
      x.setAttribute("aria-selected", String(x === b));
    }
    for (const p of bar.parentElement.querySelectorAll(".dlg-page")) p.hidden = p.dataset.tab !== b.dataset.tab;
  });
}
$("settings-btn").onclick = () => {
  renderChatLogSettings();
  $("bot-dd").value = settings.botDrawDistance;
  $("bot-dd-val").textContent = settings.botDrawDistance;
  $("dd").value = settings.drawDistance;
  $("dd-val").textContent = settings.drawDistance;
  $("set-backend").value = settings.backend;
  $("tex-size").value = String(settings.maxTextureSize);
  $("asset-detail").value = settings.assetDetail === "low" ? "low" : "full";
  $("gfx-shadows").value = String(settings.graphics.shadows || 0);
  $("environment").value = settings.environment;
  $("load-textures").checked = settings.loadTextures !== false;
  $("gfx-water").checked = !!settings.graphics.transparentWater;
  $("gfx-ao").checked = !!settings.graphics.ambientOcclusion;
  $("gfx-ssr").checked = !!settings.graphics.ssr;
  $("gfx-mirrors").checked = !!settings.graphics.mirrors;
  $("gfx-pbr").checked = settings.graphics.pbr !== false;
  $("gfx-lights").value = String(settings.graphics.localLights || 0);
  $("max-particles").value = settings.maxParticles;
  $("particles-val").textContent = settings.maxParticles;
  $("show-hover").checked = settings.showHoverText;
  $("show-own").checked = settings.showOwnName;
  renderMcp();
  renderAiSettings();
  $("settings-dialog").showModal();
};
$("environment").innerHTML = $("view-env").innerHTML = ENVIRONMENT_CHOICES.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
$("view-env").onchange = () => {
  settings.environment = $("view-env").value;
  $("environment").value = settings.environment;
  graphics.environment?.setChoice(settings.environment);
  saveSettings();
};
$("bot-dd").oninput = () => {
  settings.botDrawDistance = Number($("bot-dd").value);
  $("bot-dd-val").textContent = settings.botDrawDistance;
  for (const s of onlineSessions()) if (!s.rendered) s.agent.drawDistance = settings.botDrawDistance;
  saveSettings();
};
$("dd").oninput = () => {
  settings.drawDistance = Number($("dd").value);
  $("dd-val").textContent = settings.drawDistance;
  graphics.applySettings();
  saveSettings();
};
const applyGfx = () => {
  settings.backend = $("set-backend").value;
  settings.maxTextureSize = Number($("tex-size").value);
  settings.assetDetail = $("asset-detail").value;
  settings.environment = $("environment").value;
  settings.loadTextures = $("load-textures").checked;
  settings.showHoverText = $("show-hover").checked;
  settings.showOwnName = $("show-own").checked;
  settings.graphics = {
    ...settings.graphics,
    shadows: Number($("gfx-shadows").value),
    localLights: Number($("gfx-lights").value),
    transparentWater: $("gfx-water").checked,
    ambientOcclusion: $("gfx-ao").checked,
    ssr: $("gfx-ssr").checked,
    mirrors: $("gfx-mirrors").checked,
    pbr: $("gfx-pbr").checked,
  };
  graphics.applySettings();
  renderEnvPicker();
  saveSettings();
};
for (const id of ["set-backend", "tex-size", "asset-detail", "gfx-shadows", "gfx-lights", "environment", "load-textures", "gfx-water", "gfx-ao", "gfx-ssr", "gfx-mirrors", "gfx-pbr", "show-hover", "show-own"]) $(id).onchange = applyGfx;
$("max-particles").oninput = () => {
  settings.maxParticles = Number($("max-particles").value);
  $("particles-val").textContent = settings.maxParticles;
  graphics.applySettings();
  saveSettings();
};

// ---------------------------------------------------------------------------
// Keys: Firestorm's bindings and menu shortcuts, for the account on screen
// ---------------------------------------------------------------------------
const held = new Set(); // key names held down
const padHeld = new Set(); // move pad commands held down
let mods = { ctrlKey: false, altKey: false, shiftKey: false };
let crouchToggle = false; // Shift+C: crouch / fly down until pressed again
let lastTap = { cmd: null, at: 0 }; // tap-tap-hold run
let runKey = null;
let buttonFlags = 0; // LBUTTON_* / ML_LBUTTON_* while a script listens to the mouse button
const TAP_RUN_MS = 250; // NUDGE_TIME in the desktop viewer
const RUN_COMMANDS = new Set(["push_forward", "push_backward", "slide_left", "slide_right"]);
const BUTTON_FLAGS = CONTROL.LBUTTON_DOWN | CONTROL.LBUTTON_UP | CONTROL.ML_LBUTTON_DOWN | CONTROL.ML_LBUTTON_UP;
const isTyping = () => ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
const inputMode = (a) => (a.mouselook ? "first_person" : a.sitting ? "sitting" : "third_person");
const buildOf = (s) => (s ? tools.get(s.id)?.buildUI : null);

function openChat(prefill = "") {
  const t = $("chat-text");
  if (prefill && !t.value) t.value = prefill;
  t.focus();
}

/** Ctrl+W: close the front-most window (a tool window or a panel). */
function closeFrontWindow(all = false) {
  const open = [...document.querySelectorAll("#hud .floater:not([hidden]), #center .panel:not([hidden])")];
  if (!open.length) return;
  const z = (el) => Number(el.style.zIndex) || 0;
  open.sort((a, b) => z(b) - z(a));
  for (const el of all ? open : open.slice(0, 1)) el.hidden = true;
  worldMap && $("panel-map").hidden && worldMap.hide();
}

function lookAtSelection(s, zoom) {
  const e = buildOf(s)?.primary;
  const world = worldFor(s);
  const node = e?.group || e?.mesh;
  if (!node || !world) return false;
  const p = node.getWorldPosition(world.camera.position.clone());
  world.focusOn(p);
  if (zoom) world.cam.distance = Math.max(1, (Math.max(...(e.obj.scale || [1, 1, 1])) || 1) * 2);
  return true;
}

function buildSelection(s, fn) {
  const b = buildOf(s);
  const e = b?.primary;
  if (!e) return; // nothing selected
  fn(e.region, b.selection.filter((x) => x.region === e.region).map((x) => x.obj.localId));
}

// Menu accelerators, keyed "MASK KEY" as in key_bindings.xml (CTL, ALT, SHIFT).
// The ones with Ctrl or Alt also work while typing, as menu shortcuts do.
const MENU = {
  "CTL I": () => showSide("inventory"), // Inventory
  "CTL_SHIFT G": () => showSide("groups"), // Groups
  "CTL_ALT H": () => chatHistory.toggle(), // Chat history (Ctrl+Shift+L is Unlink)
  "CTL_ALT G": () => gallery.toggle(), // Gallery
  "CTL_SHIFT S": () => takePicture(), // Snapshot
  "CTL_SHIFT R": () => toggleRecording(), // Record a video: start / stop
  "CTL_SHIFT P": () => showSide("profile"), // My profile
  "CTL B": () => toggleBuild(), // Build
  "CTL 1": (s) => buildTool(s, "focus"), // Build: Focus tool
  "CTL 3": (s) => buildTool(s, "edit"), // Build: Edit tool
  "CTL 4": (s) => buildTool(s, "create"), // Build: Create tool
  "CTL F": () => $("search-btn").click(), // Search
  "CTL T": () => openChat(), // Conversations
  "CTL H": () => openChat(), // Nearby chat
  "CTL PGUP": () => stepChatTab(-1), // Previous conversation
  "CTL PGDN": () => stepChatTab(1), // Next conversation
  "CTL_SHIFT F": () => showSide("friends"), // Friends
  "CTL_SHIFT A": () => showSide("people"), // Nearby avatars
  "CTL P": () => $("settings-btn").click(), // Preferences
  "CTL_SHIFT M": (s) => {
    // Mini-map
    const wrap = $("minimap-wrap");
    const in3d = $("center").classList.contains("rendered");
    const showing = !wrap.hidden && (!in3d || wrap.classList.contains("in-3d"));
    if (!showing && s.agent.rlv && !s.agent.rlv.canSeeMinimap()) return s.system("The mini-map is hidden at the moment (RLV).");
    // in 3D it is off by default: the shortcut shows it there too
    if (in3d) {
      wrap.classList.toggle("in-3d", !showing);
      if (!showing) wrap.hidden = false;
    } else wrap.hidden = showing;
  },
  "CTL R": (s) => {
    s.agent.setAlwaysRun(!s.agent.alwaysRun);
    s.system(s.agent.alwaysRun ? "Always run: on" : "Always run: off");
  },
  "ALT_SHIFT S": (s) => (s.agent.sitting ? s.agent.stand() : s.agent.sitOnGround()), // Sit down / stand up
  "CTL_ALT S": (s) => s.agent.sitOnGround(), // Force ground sit
  "CTL_SHIFT H": (s) => s.agent.teleportHome(), // Teleport home
  "ALT_SHIFT U": () => $("app").classList.toggle("ui-hidden"), // Show user interface
  "ALT_SHIFT H": (s) => {
    // Show HUD attachments
    const world = worldFor(s);
    if (!world) return;
    world.showHud = !world.showHud;
    s.system(world.showHud ? "HUD attachments shown" : "HUD attachments hidden");
  },
  "CTL W": () => closeFrontWindow(), // Close window
  "CTL_SHIFT W": () => closeFrontWindow(true), // Close all windows
  "CTL 0": (s) => worldFor(s)?.zoomCamera(0.8), // Zoom in
  "CTL 9": (s) => worldFor(s)?.resetView(), // Zoom default
  "CTL 8": (s) => worldFor(s)?.zoomCamera(1.25), // Zoom out
  "CTL D": (s) => buildSelection(s, (r, ids) => s.agent.builder.duplicate(r, ids)), // Duplicate
  "CTL L": (s) => buildSelection(s, (r, ids) => s.agent.builder.link(r, [...ids].reverse())), // Link (last selected is the root)
  "CTL_SHIFT L": (s) => buildSelection(s, (r, ids) => s.agent.builder.unlink(r, ids)), // Unlink
  // without Ctrl/Alt: not while typing
  "NONE M": (s) => (worldFor(s) ? setMouselook(!s.agent.mouselook) : false), // Mouselook (with the 3D view)
  "NONE H": (s) => lookAtSelection(s, false), // Focus on selection
  "SHIFT H": (s) => lookAtSelection(s, true), // Zoom to selection
  "NONE DEL": (s) => {
    const b = buildOf(s);
    return b?.active && b.selection.length ? (b.deleteSelection(), true) : false;
  },
};
const TYPING_SAFE = (mask) => mask.includes("CTL") || mask.includes("ALT");

window.addEventListener("keydown", (e) => {
  mods = { ctrlKey: e.ctrlKey || e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey };
  const s = focused();
  const a = s?.agent;
  if (!s?.online || document.querySelector("dialog[open]")) return;
  // Alt is the camera modifier; keep the browser from moving focus to its menu bar
  if (e.key === "Alt" && !isTyping()) e.preventDefault();
  const key = keyName(e.code);
  const mask = maskName(mods);
  const world = worldFor(s);
  if (key === "ESCAPE") {
    // Reset View (Shift+Esc: Reset Camera Angles); also closes menus and leaves text fields
    $("ctxmenu").hidden = true;
    if (isTyping()) return document.activeElement.blur();
    if (a.mouselook) setMouselook(false);
    if (buildOf(s)?.active) buildOf(s).deselectAll();
    if (e.shiftKey) world?.resetCameraAngles();
    else world?.resetView();
    return;
  }
  const typing = isTyping();
  const menu = key && MENU[`${mask} ${key}`];
  if (menu && (!typing || TYPING_SAFE(mask))) {
    if (e.repeat) return e.preventDefault();
    if (menu(s) !== false) {
      e.preventDefault();
      return;
    }
  }
  if (typing || mods.ctrlKey) return;
  const cmd = commandFor(inputMode(a), key, mask);
  if (!cmd) return;
  e.preventDefault();
  if (e.repeat) return;
  held.add(key);
  if (RUN_COMMANDS.has(cmd)) {
    const now = performance.now();
    if (lastTap.cmd === cmd && now - lastTap.at < TAP_RUN_MS && !a.running) {
      a.setRunning(true);
      runKey = key;
    }
    lastTap = { cmd, at: now };
  }
  if (ONE_SHOT.has(cmd)) oneShot(s, cmd);
});
window.addEventListener("keyup", (e) => {
  mods = { ctrlKey: e.ctrlKey || e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey };
  const key = keyName(e.code);
  held.delete(key);
  if (key && key === runKey) {
    runKey = null;
    focused()?.agent?.setRunning(false);
  }
});
window.addEventListener("blur", () => {
  held.clear();
  padHeld.clear();
  mods = { ctrlKey: false, altKey: false, shiftKey: false };
  if (runKey) focused()?.agent?.setRunning(false);
  runKey = null;
});

function oneShot(s, cmd) {
  const a = s.agent;
  if (cmd === "toggle_fly" && !a.sitting) a.setFlying(!a.flying);
  else if (cmd === "toggle_down") crouchToggle = !crouchToggle;
  else if (cmd === "start_chat") openChat();
  else if (cmd === "start_gesture") openChat("/");
  else if (cmd === "roll_reset" && worldFor(s)) worldFor(s).cam.roll = 0;
}

for (const b of document.querySelectorAll("[data-move]")) {
  const cmd = b.dataset.move;
  const up = () => {
    padHeld.delete(cmd);
    b.classList.remove("held");
  };
  b.addEventListener("pointerdown", (e) => {
    b.setPointerCapture(e.pointerId);
    padHeld.add(cmd);
    b.classList.add("held");
  });
  b.addEventListener("pointerup", up);
  b.addEventListener("pointercancel", up);
}

function stopMoving(s) {
  held.clear();
  padHeld.clear();
  crouchToggle = false;
  runKey = null;
  buttonFlags = 0;
  const a = s?.agent;
  if (a?.status === "online") {
    if (a.running) a.setRunning(false);
    if (a.controls) {
      a.controls = 0;
      a.sendAgentUpdate(true);
    }
  }
}

// Key-held camera rates
const ORBIT_RATE = 1.5, PITCH_RATE = 1.0, ZOOM_RATE = 1.2, PAN_RATE = 350, ROLL_RATE = 1.0;
function applyMovement(dt) {
  const s = focused();
  const a = s?.agent;
  if (!a || a.status !== "online") return;
  const world = worldFor(s);
  const mode = inputMode(a);
  const mask = maskName(mods);
  let c = 0, moved = false;
  const grabbed = (flag) => a.controlGrabbed(flag);
  const control = (flag) => {
    c |= flag;
    moved = true;
  };
  // the turn keys: TURN_* and, as the desktop viewer sends, YAW_* (a script's CONTROL_ROT_LEFT / _RIGHT)
  const turn = (dir) => {
    if (!a.sitting) a.bodyYaw += dir * 2.0 * dt;
    control(dir > 0 ? CONTROL.TURN_LEFT | CONTROL.YAW_POS : CONTROL.TURN_RIGHT | CONTROL.YAW_NEG);
  };
  const turnGrabbed = () => [CONTROL.TURN_LEFT, CONTROL.TURN_RIGHT, CONTROL.YAW_POS, CONTROL.YAW_NEG].some(grabbed);
  // sitting: the keys move the camera, unless a script (a vehicle, say) took them
  const sitOr = (flag, camFn) => (grabbed(flag) || !world ? control(flag) : camFn());
  const orbit = (dir) => world?.orbitCamera(dir * ORBIT_RATE * dt, 0);
  const pitch = (dir) => world?.orbitCamera(0, dir * PITCH_RATE * dt);
  const zoom = (dir) => world?.zoomCamera(Math.exp(-dir * ZOOM_RATE * dt));
  const pan = (x, y) => world?.panCamera(x * PAN_RATE * dt, y * PAN_RATE * dt);
  const cmds = [...[...held].map((k) => commandFor(mode, k, mask)), ...padHeld];
  for (const cmd of cmds) {
    switch (cmd) {
      case "push_forward": control(CONTROL.AT_POS); break;
      case "push_backward": control(CONTROL.AT_NEG); break;
      case "slide_left": control(CONTROL.LEFT_POS); break;
      case "slide_right": control(CONTROL.LEFT_NEG); break;
      case "turn_left": turn(1); break;
      case "turn_right": turn(-1); break;
      case "jump": crouchToggle = false; control(CONTROL.UP_POS); break;
      case "push_down": control(CONTROL.UP_NEG); break;
      case "stop_moving": c |= CONTROL.STOP; break;
      case "spin_around_cw": orbit(1); break;
      case "spin_around_ccw": orbit(-1); break;
      case "spin_over": pitch(1); break;
      case "spin_under": pitch(-1); break;
      case "move_forward": zoom(1); break;
      case "move_backward": zoom(-1); break;
      case "pan_left": pan(-1, 0); break;
      case "pan_right": pan(1, 0); break;
      case "pan_up": pan(0, -1); break;
      case "pan_down": pan(0, 1); break;
      case "roll_left": if (world) world.cam.roll -= ROLL_RATE * dt; break;
      case "roll_right": if (world) world.cam.roll += ROLL_RATE * dt; break;
      case "spin_around_cw_sitting": turnGrabbed() ? turn(1) : orbit(1); break;
      case "spin_around_ccw_sitting": turnGrabbed() ? turn(-1) : orbit(-1); break;
      case "move_forward_sitting": sitOr(CONTROL.AT_POS, () => zoom(1)); break;
      case "move_backward_sitting": sitOr(CONTROL.AT_NEG, () => zoom(-1)); break;
      case "spin_over_sitting": sitOr(CONTROL.UP_POS, () => pitch(1)); break;
      case "spin_under_sitting": sitOr(CONTROL.UP_NEG, () => pitch(-1)); break;
      // Space in a vehicle: up and down at once, which a script can tell from E or C alone (a brake)
      case "brake_sitting": if (grabbed(CONTROL.UP_POS) && grabbed(CONTROL.UP_NEG)) control(CONTROL.UP_POS | CONTROL.UP_NEG); break;
      default: break;
    }
  }
  if (crouchToggle && !(c & CONTROL.UP_POS)) c |= CONTROL.UP_NEG;
  // moving the avatar brings the camera back behind it, as in the desktop viewer
  if (moved && !a.sitting && world && world.cam.mode !== "follow") world.resetCamera();
  if (moved && !s.cameraLive) s.headlessCamera();
  const prev = a.controls;
  a.controls = (a.controls & (CONTROL.STAND_UP | CONTROL.SIT_ON_GROUND)) | c | buttonFlags;
  if (a.controls !== prev || c & (CONTROL.TURN_LEFT | CONTROL.TURN_RIGHT)) a.sendAgentUpdate(a.controls !== prev);
}

// With the 3D view on screen, movement runs once per frame; otherwise on a timer.
graphics.onFrame = (dt) => {
  if (graphics.session?.id === focusedId) applyMovement(dt);
};
let lastTick = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  const s = focused();
  if (!s || !worldFor(s) || graphics.paused) applyMovement(dt);
  minimap?.draw();
}, 50);
// positions, distances, counters
setInterval(() => {
  dirty.add("accounts");
  if (focused()) {
    dirty.add("place");
    renderInfo();
  }
  scheduleRender();
}, 1000);

// ---------------------------------------------------------------------------
// Mouse in the 3D view, as in Firestorm:
//   click                 touch / select (build) / sit, or the script's button when a script took it
//   right click           context menu
//   Alt + click           focus on the point clicked (the camera stays where it is)
//   Alt + drag            orbit around the focus left/right, zoom with up/down
//   Ctrl + Alt + drag     orbit left/right and up/down
//   Ctrl + Alt + Shift    pan
//   wheel                 zoom
//   mouselook: the left button goes to scripts (ML_LBUTTON)
// ---------------------------------------------------------------------------
const viewHost = $("view-host");
let drag = null;
let scriptClick = false;
let hudGrab = null; // a HUD held down: { grab, entry, lastMove }
const viewCtx = () => {
  const s = focused();
  const world = worldFor(s);
  return world && s.online ? { s, a: s.agent, world, canvas: graphics.canvas } : null;
};

/** The left button as a control for scripts (llTakeControls with CONTROL_LBUTTON / CONTROL_ML_LBUTTON). */
function scriptButton(a, down, mouselook) {
  buttonFlags = down ? (mouselook ? CONTROL.ML_LBUTTON_DOWN : CONTROL.LBUTTON_DOWN) : mouselook ? CONTROL.ML_LBUTTON_UP : CONTROL.LBUTTON_UP;
  a.controls = (a.controls & ~BUTTON_FLAGS) | buttonFlags;
  a.sendAgentUpdate(true);
  if (!down) buttonFlags = 0; // the release goes out once
}

function setMouselook(on, { force = false, session = focused() } = {}) {
  const s = session;
  const a = s?.agent;
  const world = worldFor(s);
  if (!a || (!world && on)) return;
  // RLV: no mouselook while the camera must stay back, no leaving it at @camdistmax:0
  const lim = a.rlv?.camera();
  if (lim && !force && on && lim.minDist > 0) return s.system("Mouselook is restricted at the moment (RLV).");
  if (lim && !on && lim.maxDist === 0 && !force) return;
  a.mouselook = on;
  a.ao?.inMouselook(on);
  if (world) {
    world.cam.mlPitch = 0;
    world.resetCamera();
  }
  if (on) graphics.canvas?.requestPointerLock?.();
  else document.exitPointerLock?.();
}

/** Press on a HUD: touch_start now, touch while held, touch_end on release (as the desktop viewer). */
function pressHud(a, hit) {
  const e = hit.entry;
  hudGrab = { grab: a.grab(e.region, e.obj, hit.face, hit.surface), entry: e, lastMove: 0 };
}
function releaseHud() {
  hudGrab?.grab.release();
  hudGrab = null;
}

viewHost.addEventListener("pointerdown", (e) => {
  $("ctxmenu").hidden = true;
  const v = viewCtx();
  if (!v || e.target !== v.canvas) return;
  v.canvas.focus();
  if (e.button !== 0) return;
  if (v.a.mouselook) {
    if (document.pointerLockElement !== v.canvas) v.canvas.requestPointerLock?.();
    scriptButton(v.a, true, true);
    return;
  }
  if (buildOf(v.s)?.gizmoHover) return; // the gizmo handles this drag
  v.canvas.setPointerCapture(e.pointerId);
  // HUDs are over everything, and stay clickable while a script holds the mouse button
  const hudHit = !e.altKey ? v.world.hudAt(e.clientX, e.clientY) : null;
  if (hudHit) return pressHud(v.a, hudHit);
  if (!e.altKey && v.a.controlGrabbed(CONTROL.LBUTTON_DOWN)) {
    scriptClick = true;
    scriptButton(v.a, true, false);
    return;
  }
  drag = { x: e.clientX, y: e.clientY, moved: false, cam: e.altKey };
  const b = buildOf(v.s);
  if (!e.altKey && b?.active && b.tool === "edit" && !v.world.pick(e.clientX, e.clientY)?.entry) drag.marquee = b.beginMarquee(e.clientX, e.clientY);
  if (e.altKey) {
    const hit = v.world.pick(e.clientX, e.clientY, { hud: false });
    if (hit?.point) v.world.focusOn(hit.point);
    else v.world.beginOrbit();
  }
});
viewHost.addEventListener("pointermove", (e) => {
  const v = viewCtx();
  if (!v) return;
  if (v.a.mouselook && document.pointerLockElement === v.canvas) {
    v.a.bodyYaw -= e.movementX * 0.003;
    v.world.cam.mlPitch = Math.max(-1.4, Math.min(1.4, v.world.cam.mlPitch + e.movementY * 0.003));
    return;
  }
  if (hudGrab) {
    // dragging over the HUD: touch events with where the pointer is now (sliders, dials)
    const now = performance.now();
    if (now - hudGrab.lastMove < 50) return;
    hudGrab.lastMove = now;
    const h = v.world.hudAt(e.clientX, e.clientY);
    if (h && h.entry === hudGrab.entry) hudGrab.grab.move(h.face, h.surface);
    return;
  }
  if (!drag) return updateHoverCursor(v, e);
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (drag.marquee) return buildOf(v.s)?.moveMarquee(e.clientX, e.clientY);
  if (!drag.moved || !drag.cam) return; // a plain drag does nothing, as in Firestorm
  if (e.altKey && e.ctrlKey && e.shiftKey) v.world.panCamera(dx, dy);
  else if (e.altKey && e.ctrlKey) v.world.orbitCamera(-dx * 0.006, dy * 0.005);
  else if (e.altKey) {
    v.world.orbitCamera(-dx * 0.006, 0);
    v.world.zoomCamera(Math.exp(dy * 0.006));
  }
});
viewHost.addEventListener("pointerup", (e) => {
  const v = viewCtx();
  const d = drag;
  drag = null;
  if (!v || e.button !== 0) return;
  if (hudGrab) return releaseHud();
  if (v.a.mouselook) return scriptButton(v.a, false, true);
  if (scriptClick) {
    scriptClick = false;
    return scriptButton(v.a, false, false);
  }
  if (d?.marquee) {
    buildOf(v.s)?.endMarquee(e.shiftKey);
    if (d.moved) return;
  }
  if (d && !d.moved && !d.cam) clickWorld(v, e);
});
viewHost.addEventListener("pointercancel", () => releaseHud());

// a hand over HUDs, as over touchable things in the desktop viewer
let hoverPending = false;
function updateHoverCursor(v, e) {
  if (hoverPending || v.a.mouselook) return;
  hoverPending = true;
  requestAnimationFrame(() => {
    hoverPending = false;
    const w = viewCtx();
    if (w) w.canvas.style.cursor = w.world.hudAt(e.clientX, e.clientY) ? "pointer" : "";
  });
}

viewHost.addEventListener("auxclick", (e) => e.button === 1 && e.preventDefault()); // no autoscroll on the middle button
viewHost.addEventListener("wheel", (e) => {
  const v = viewCtx();
  if (!v) return;
  v.world.zoomCamera(e.deltaY > 0 ? 1.12 : 0.89);
  e.preventDefault();
}, { passive: false });
viewHost.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  const v = viewCtx();
  if (!v || v.a.mouselook) return;
  const hit = v.world.pick(e.clientX, e.clientY);
  if (hit) showContextMenu(v, e.clientX, e.clientY, hit);
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest("#ctxmenu")) $("ctxmenu").hidden = true;
});

// Inventory drag and drop onto the 3D view: objects rez where dropped,
// clothing / attachments are worn, textures go onto the face under the cursor.
viewHost.addEventListener("dragover", (e) => {
  if (dragState.current?.kind === "item" && viewCtx()) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});
viewHost.addEventListener("drop", (e) => {
  const d = dragState.current;
  dragState.current = null;
  const v = viewCtx();
  if (!d || d.kind !== "item" || !v?.a.inventory) return;
  e.preventDefault();
  const { s, a, world } = v;
  const inv = a.inventory;
  const it = inv.resolve(inv.items.get(d.id));
  if (!it) return;
  const hit = world.pick(e.clientX, e.clientY, { hud: false });
  const fail = (err) => toast("Inventory", err.message || String(err), undefined, undefined, s.label);
  if (it.type === ASSET.OBJECT) {
    if (!hit) return;
    const r = hit.entry ? hit.entry.region : a.region;
    const local = world.regionNode(r).group.worldToLocal(hit.point.clone());
    inv.rez(it, { position: [local.x, local.y, local.z + 0.5], region: r });
  } else if (it.type === ASSET.CLOTHING || it.type === ASSET.BODYPART) {
    inv.wear([it]).catch(fail);
  } else if (it.type === ASSET.TEXTURE) {
    const b = buildOf(s);
    if (!hit?.entry) return toast("Texture", "Drop the texture on a face of an object you can modify.");
    if (!b) return;
    if (!(hit.entry.obj.flags & 0x4)) return toast("Texture", "You can't modify that object.");
    b.applyTextureToFace(hit.entry, hit.face, it.assetId);
  } else if (it.type === ASSET.LANDMARK) {
    inv.teleportToLandmark(it);
  } else if (it.type === ASSET.ANIMATION) {
    inv.playAnimation(it, true);
  }
});

function clickWorld({ s, a, world }, e) {
  const hit = world.pick(e.clientX, e.clientY);
  if (buildOf(s)?.handleClick(hit, e)) return;
  if (!hit?.entry) return;
  const root = world.rootOf(hit.entry);
  // Left click: touch scripted objects, or sit when the object asks for it
  if (root.obj.pcode === PCODE_AVATAR) return;
  if (hit.entry.obj.clickAction === 1) a.sit(root.obj.fullId);
  else a.touch(hit.entry.region, hit.entry.obj, hit.face, hit.surface);
}

/** What the viewer received and built for an object (for diagnosing rendering). */
function showDebug({ s, world }, e) {
  const o = e.obj;
  const sc = o.extra?.sculpt;
  const m = sc && sc.type === 5 ? world.assets.meshes.get(sc.textureId) : null;
  const fail = sc ? world.assets.failures.filter((f) => f.id === sc.textureId).pop() : null;
  const lines = [
    `local id ${o.localId} · pcode ${o.pcode} · ${o.compressed ? "compressed update" : "full update"}`,
    `extra params: ${Object.keys(o.extra || {}).filter((k) => !k.startsWith("_")).join(", ") || "none"}`,
    sc ? `sculpt/mesh: type ${sc.type}${sc.type === 5 ? " (mesh)" : ""} asset ${sc.textureId}` : "no sculpt/mesh parameter: drawn as a prim",
    m ? `mesh load: ${m.state}${m.lod ? ` (${m.lod})` : ""}` : "",
    fail ? `last error: ${fail.error}` : "",
    `drawn: ${e.mesh ? `${e.mesh.isSkinnedMesh ? "rigged " : ""}${e.mesh.geometry?.attributes?.position?.count ?? "?"} vertices` : "nothing"}`,
    `prim path 0x${(o.volume?.pathCurve ?? 0).toString(16)} profile 0x${(o.volume?.profileCurve ?? 0).toString(16)} · scale ${(o.scale || []).map((v) => v.toFixed(2)).join(" × ")}`,
    `build ${__BUILD__}`,
  ].filter(Boolean);
  console.log("[debug]", lines.join(" | "));
  toast(`Debug: ${o.text?.split("\n")[0] || "object " + o.localId}`, lines.join("\n"), [{ label: "Copy", fn: () => navigator.clipboard?.writeText(lines.join("\n")) }, { label: "Close" }], 0, s.label);
}

/** Edit an object from the right-click menu: the Build tab with it selected (optionally on a tab). */
function editObject(s, e, tab) {
  if (!needOnline(s, "Build")) return;
  if (settings.sideTab !== "build") showSide("build");
  const b = buildOf(s);
  if (!b) return toast("Build", "Building needs 3D graphics: turn 3D on for this account.", undefined, undefined, s.label);
  if (!b.active) b.f.show();
  b.edit(e, tab);
}

/** Switch the build window's tool (Focus, Edit, Create), opening the Build tab. */
function buildTool(s, tool) {
  if (!needOnline(s, "Build")) return;
  if (settings.sideTab !== "build") showSide("build");
  buildOf(s)?.setTool(tool);
}

/** Inspect: every prim of the object under the pointer, in the Inspect window. */
function inspectObject({ s, a, world }, e) {
  const root = world.rootOf(e);
  const prims = [root];
  for (const x of world.objects.values()) if (x !== root && x.region === root.region && x.obj.pcode !== PCODE_AVATAR && world.rootOf(x) === root) prims.push(x);
  const title = a.builder?.properties.get(root.obj.fullId)?.name || root.obj.text?.split("\n")[0] || "Object";
  toolsFor(s).inspectUI?.show(root.region, prims, title);
}

function showContextMenu(v, x, y, hit) {
  const { s, a, world } = v;
  const menu = $("ctxmenu");
  menu.replaceChildren();
  const add = (label, fn) => menu.append(button(label, () => {
    menu.hidden = true;
    fn();
  }));
  const title = Object.assign(document.createElement("div"), { className: "title" });
  menu.append(title);
  const sep = () => menu.append(Object.assign(document.createElement("hr"), { className: "sep" }));
  if (hit.terrain) {
    title.textContent = "Land";
    const p = hit.point;
    add("Sit here", () => a.sitOnGround());
    add("Teleport here", () => a.teleportTo(a.region.name, p.x, p.y, p.z + 1, { kind: "local" }).catch((err) => s.system(err.message)));
    sep();
    add("Create here…", () => buildTool(s, "create"));
  } else {
    const e = hit.entry;
    const root = world.rootOf(e);
    if (root.obj.pcode === PCODE_AVATAR || e.obj.pcode === PCODE_AVATAR) {
      const av = e.obj.pcode === PCODE_AVATAR ? e : root;
      const hidden = a.rlv?.hideNames(av.obj.fullId);
      title.textContent = hidden ? anonymName(av.obj.fullId) : a.nameOf(av.obj.fullId);
      if (!hidden) {
        add("Profile", () => toolsFor(s).showProfile(av.obj.fullId, a.nameOf(av.obj.fullId)));
        add("Send IM", () => openIM(s, av.obj.fullId));
        add("Offer teleport", () => a.offerTeleport(av.obj.fullId));
        if (av.obj.fullId !== a.agentId) add("Pay…", () => openPay(s, { kind: "person", id: av.obj.fullId, name: a.nameOf(av.obj.fullId) }));
      }
    } else {
      // as Firestorm's object menu: use it, then edit / inspect / open, then take and delete
      const props = a.builder?.properties.get(root.obj.fullId);
      const mine = ownedBy(root.obj, a.agentId);
      const canMod = !!(e.obj.flags & 0x4);
      const canCopy = !!(root.obj.flags & 0x8);
      title.textContent = props?.name || e.obj.text?.split("\n")[0] || "Object";
      add(props?.touchName || "Touch", () => a.touch(e.region, e.obj, hit.face, hit.surface));
      if (hit.hud) add("Detach", () => a.detachObject(e.region, root.obj));
      else add(props?.sitName || "Sit here", () => a.sit(root.obj.fullId));
      // a script in it takes money: pay the prim that was clicked (or its root)
      if (!hit.hud && ((e.obj.flags | root.obj.flags) & FLAGS_TAKES_MONEY)) {
        const payee = e.obj.flags & FLAGS_TAKES_MONEY ? e.obj : root.obj;
        add("Pay…", () => openPay(s, { kind: "object", id: payee.fullId, name: props?.name || "Object", region: e.region }));
      }
      sep();
      add("Edit", () => editObject(s, e));
      add("Inspect", () => inspectObject(v, e));
      if (!hit.hud) add("Open", () => editObject(s, root, "content"));
      if (!hit.hud && (mine || canCopy)) {
        sep();
        if (mine) add("Take", () => a.builder.take(e.region, [root.obj.localId]));
        if (canCopy) add("Take copy", () => a.builder.takeCopy(e.region, [root.obj.localId]));
        if (mine || canMod) add("Delete", async () => {
          if (await confirmBox("Delete this object? It goes to your Trash.", { ok: "Delete" })) a.builder.delete(e.region, [root.obj.localId]);
        });
      }
      sep();
      add("Copy key", () => navigator.clipboard?.writeText(root.obj.fullId));
      add("Debug info", () => showDebug(v, e));
    }
  }
  menu.hidden = false;
  menu.style.left = `${Math.min(x, innerWidth - 190)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 10)}px`;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
focus(sessions.has(settings.focused) ? settings.focused : accounts[0]?.id || null);
(async () => {
  for (const acc of accounts) {
    if (!acc.autoLogin || !acc.passHash) continue;
    loginSession(sessionFor(acc));
    await new Promise((r) => setTimeout(r, 3000));
  }
})();
