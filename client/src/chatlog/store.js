// Where chat logs are kept: one text file per conversation, in a folder per
// account. Three stores with one shape:
// - DesktopStore: a folder on disk, through the desktop app (src-tauri/src/chatlog.rs).
// - FolderStore: a folder the user picked in a browser that can write to one
//   (File System Access: Chrome, Edge); the browser asks again for access
//   after a restart, and lines wait in the browser until it is given.
// - BrowserStore: inside the browser (IndexedDB), for any browser.
// Each has append(account, file, text), list(), read(account, file),
// search(query, limit) and describe().
import { invoke } from "../net/platform.js";

/** A name usable as a folder or file name everywhere. */
export function safeName(s) {
  let out = "";
  for (const c of String(s ?? "")) out += c < " " || '<>:"/\\|?*'.includes(c) ? "_" : c;
  out = out.trim().replace(/^\.+|\.+$/g, "").trim();
  return out.slice(0, 100) || "_";
}

/** Lines with the query (any case) in the files given, newest file first. */
export async function searchFiles(store, files, query, limit = 500) {
  const q = query.trim().toLowerCase();
  const out = [];
  if (!q) return out;
  for (const f of [...files].sort((a, b) => b.modified - a.modified)) {
    let text;
    try {
      text = await store.read(f.account, f.file);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(q)) continue;
      out.push({ account: f.account, file: f.file, line: i, text: lines[i] });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export class DesktopStore {
  constructor(dir) {
    this.dir = dir;
    this.kind = "desktop";
  }
  ready() {
    return Promise.resolve(true);
  }
  append(account, file, text) {
    return invoke("chatlog_append", { dir: this.dir, account, file, text });
  }
  list() {
    return invoke("chatlog_list", { dir: this.dir });
  }
  read(account, file) {
    return invoke("chatlog_read", { dir: this.dir, account, file });
  }
  search(query, limit = 500) {
    return invoke("chatlog_search", { dir: this.dir, query, limit });
  }
  reveal(account = null) {
    return invoke("chatlog_reveal", { dir: this.dir, account });
  }
  describe() {
    return this.dir;
  }
}

export class FolderStore {
  constructor(handle) {
    this.root = handle;
    this.kind = "folder";
  }
  /** Whether the page may write to the folder now; `ask` asks the user (needs a click). */
  async ready(ask = false) {
    const mode = { mode: "readwrite" };
    if ((await this.root.queryPermission(mode)) === "granted") return true;
    return ask && (await this.root.requestPermission(mode)) === "granted";
  }
  async append(account, file, text) {
    const dir = await this.root.getDirectoryHandle(account, { create: true });
    const fh = await dir.getFileHandle(file, { create: true });
    const size = (await fh.getFile()).size;
    const w = await fh.createWritable({ keepExistingData: true });
    await w.seek(size);
    await w.write(text);
    await w.close();
  }
  async list() {
    const out = [];
    for await (const [account, h] of this.root.entries()) {
      if (h.kind !== "directory") continue;
      for await (const [file, fh] of h.entries()) {
        if (fh.kind !== "file" || !file.endsWith(".txt")) continue;
        const f = await fh.getFile();
        out.push({ account, file, size: f.size, modified: f.lastModified });
      }
    }
    return out;
  }
  async read(account, file) {
    const dir = await this.root.getDirectoryHandle(account);
    return (await (await dir.getFileHandle(file)).getFile()).text();
  }
  async search(query, limit = 500) {
    return searchFiles(this, await this.list(), query, limit);
  }
  describe() {
    return `the folder “${this.root.name}” on this computer`;
  }
}

// ---- IndexedDB: the logs kept in the browser, the picked folder, lines waiting for it --------
const DB = "jitteron-chat-logs";
let dbPromise = null;
function db() {
  return (dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      const chunks = d.createObjectStore("chunks", { keyPath: "id", autoIncrement: true });
      chunks.createIndex("key", "key");
      d.createObjectStore("pending", { keyPath: "id", autoIncrement: true });
      d.createObjectStore("handles");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}
function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result?.result ?? result);
    t.onerror = () => reject(t.error);
  }));
}
const fileKey = (account, file) => `${account}\u0000${file}`;

export class BrowserStore {
  constructor() {
    this.kind = "browser";
  }
  ready() {
    return Promise.resolve(true);
  }
  append(account, file, text) {
    return tx("chunks", "readwrite", (s) => s.add({ key: fileKey(account, file), account, file, text, t: Date.now() }));
  }
  list() {
    return db().then((d) => new Promise((resolve, reject) => {
      const files = new Map();
      const req = d.transaction("chunks").objectStore("chunks").openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve([...files.values()]);
        const v = c.value;
        const f = files.get(v.key) || { account: v.account, file: v.file, size: 0, modified: 0 };
        f.size += v.text.length;
        f.modified = Math.max(f.modified, v.t);
        files.set(v.key, f);
        c.continue();
      };
      req.onerror = () => reject(req.error);
    }));
  }
  read(account, file) {
    return tx("chunks", "readonly", (s) => s.index("key").getAll(fileKey(account, file))).then((rows) => rows.map((r) => r.text).join(""));
  }
  async search(query, limit = 500) {
    return searchFiles(this, await this.list(), query, limit);
  }
  describe() {
    return "this browser (Settings → Chat logs can download them)";
  }
}

/** The folder picked in the browser, kept between visits. */
export const savedFolder = {
  get: () => tx("handles", "readonly", (s) => s.get("folder")).catch(() => null),
  set: (h) => tx("handles", "readwrite", (s) => (h ? s.put(h, "folder") : s.delete("folder"))),
};

/** Lines for the picked folder while the browser has not given access to it yet. */
export const pending = {
  add: (account, file, text) => tx("pending", "readwrite", (s) => s.add({ account, file, text })),
  all: () => tx("pending", "readonly", (s) => s.getAll()),
  clear: () => tx("pending", "readwrite", (s) => s.clear()),
};

export const canPickFolder = () => typeof window !== "undefined" && "showDirectoryPicker" in window;
