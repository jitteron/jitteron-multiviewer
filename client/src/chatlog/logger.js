// Saving chat: every account's nearby chat, IMs and group chats as text files,
// "[2026/12/11 14:03]  Name: text" as the desktop viewers write them, in a
// folder per account. One global setting (settings.chatLog) says whether, what
// and where; lines are gathered for a moment and written together.
import { IS_TAURI, invoke } from "../net/platform.js";
import { DesktopStore, FolderStore, BrowserStore, savedFolder, pending, canPickFolder, safeName } from "./store.js";

export const CHATLOG_DEFAULTS = {
  enabled: false,
  where: IS_TAURI ? "desktop" : "browser", // desktop | folder (a picked browser folder) | browser
  path: "", // desktop: the folder; empty for the default
  nearby: true,
  ims: true,
  groups: true,
  system: false, // the viewer's own notes in nearby chat
  daily: false, // a new file each day
};

const pad = (n) => String(n).padStart(2, "0");
export function stamp(d = new Date()) {
  return `[${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}]`;
}

/** One chat line as written in the file. */
export function formatLine(line, d = new Date()) {
  const who = line.who || "";
  const text = String(line.text ?? "").replace(/\r?\n/g, " ⏎ ");
  if (!who) return `${stamp(d)}  ${text}`;
  return line.emote ? `${stamp(d)}  ${who}${text}` : `${stamp(d)}  ${who}: ${text}`;
}

/** The file a conversation goes to: "Nearby chat.txt", "Jane Resident.txt", "Builders (group).txt". */
export function fileFor(tabId, tab, { daily = false } = {}, d = new Date()) {
  const base = tabId === "local" ? "Nearby chat" : tab?.group ? `${tab.label || "Group"} (group)` : tab?.label || "IM";
  const day = daily ? ` ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : "";
  return `${safeName(base + day)}.txt`;
}

export class ChatLogger {
  constructor({ settings, saveSettings, onChange = () => {} }) {
    this.settings = settings;
    this.saveSettings = saveSettings;
    this.onChange = onChange; // where or whether changed, or the folder needs a click
    settings.chatLog = { ...CHATLOG_DEFAULTS, ...(settings.chatLog || {}) };
    if (settings.chatLog.where === "desktop" && !IS_TAURI) settings.chatLog.where = "browser";
    if (settings.chatLog.where === "folder" && !canPickFolder()) settings.chatLog.where = "browser";
    this.buffer = new Map(); // "account\0file" -> text waiting
    this.timer = null;
    this.storePromise = null;
    this.defaultDir = "";
    this.needsAccess = false; // a picked folder the browser wants a click for
    this.lastError = "";
    globalThis.addEventListener?.("pagehide", () => this.flush());
  }

  get config() {
    return this.settings.chatLog;
  }

  /** Change settings (from Settings → Chat logs). */
  update(patch) {
    Object.assign(this.config, patch);
    this.saveSettings();
    if ("where" in patch || "path" in patch) this.storePromise = null;
    this.onChange();
  }

  /** The store logs go to now (and that the history browses). */
  store() {
    return (this.storePromise ||= this.makeStore());
  }

  async makeStore() {
    const c = this.config;
    if (c.where === "desktop" && IS_TAURI) {
      this.defaultDir ||= await invoke("chatlog_default_dir").catch(() => "");
      return new DesktopStore(c.path || this.defaultDir);
    }
    if (c.where === "folder" && canPickFolder()) {
      const h = await savedFolder.get();
      if (h) {
        const s = new FolderStore(h);
        this.needsAccess = !(await s.ready().catch(() => false));
        return s;
      }
    }
    return new BrowserStore();
  }

  /** Browser: pick the folder (from a click). */
  async pickFolder() {
    const h = await window.showDirectoryPicker({ id: "chat-logs", mode: "readwrite", startIn: "documents" });
    await savedFolder.set(h);
    this.update({ where: "folder" });
    await this.regainAccess();
  }

  /** Browser: ask again for the picked folder (from a click), and write what waited. */
  async regainAccess() {
    const s = await this.store();
    if (!(s instanceof FolderStore)) return true;
    const ok = await s.ready(true).catch(() => false);
    this.needsAccess = !ok;
    if (ok) {
      for (const p of await pending.all()) await s.append(p.account, p.file, p.text);
      await pending.clear();
    }
    this.onChange();
    return ok;
  }

  /** A line was added to an account's conversation (multi/session.js "line"). */
  record(session, tabId, line) {
    const c = this.config;
    if (!c.enabled) return;
    const tab = session.tabs.get(tabId);
    const system = !line.who && (line.cls || "").includes("system");
    if (tabId === "local") {
      if (!c.nearby || (system && !c.system)) return;
    } else if (tab?.group) {
      if (!c.groups) return;
    } else if (!c.ims) return;
    const now = new Date();
    const account = safeName(session.account?.username || session.label);
    const key = `${account}\u0000${fileFor(tabId, tab, c, now)}`;
    this.buffer.set(key, (this.buffer.get(key) || "") + formatLine(line, now) + "\n");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 1500);
  }

  async flush() {
    clearTimeout(this.timer);
    if (!this.buffer.size) return;
    const batch = [...this.buffer];
    this.buffer.clear();
    let s;
    try {
      s = await this.store();
    } catch (e) {
      return this.failed(e);
    }
    const folderWaiting = s instanceof FolderStore && !(await s.ready().catch(() => false));
    for (const [key, text] of batch) {
      const [account, file] = key.split("\u0000");
      try {
        if (folderWaiting) await pending.add(account, file, text);
        else await s.append(account, file, text);
      } catch (e) {
        this.failed(e);
      }
    }
    if (folderWaiting !== this.needsAccess) {
      this.needsAccess = folderWaiting;
      this.onChange();
    }
  }

  failed(e) {
    const msg = e?.message || String(e);
    if (msg === this.lastError) return;
    this.lastError = msg;
    console.warn("[chat log]", msg);
    this.onChange();
  }

  /** Where the logs are, in words. */
  async describe() {
    return (await this.store()).describe();
  }
}
