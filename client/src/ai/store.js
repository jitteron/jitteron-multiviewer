// Where the AI chats keep their state between runs: each account's settings, buffer and
// memory, and the usage log. IndexedDB in the page (it holds far more than localStorage),
// a plain Map where there is none (tests).

const DB_NAME = "jitteron-ai";
const STORE = "kv";

export class MemoryStore {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const v = this.map.get(key);
    return v === undefined ? undefined : structuredClone(v);
  }
  async set(key, value) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key) {
    this.map.delete(key);
  }
}

export class IdbStore {
  constructor(name = DB_NAME) {
    this.ready = new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async run(mode, fn) {
    const db = await this.ready;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  get(key) {
    return this.run("readonly", (s) => s.get(key));
  }
  set(key, value) {
    return this.run("readwrite", (s) => s.put(value, key));
  }
  delete(key) {
    return this.run("readwrite", (s) => s.delete(key));
  }
}

export function defaultStore() {
  try {
    if (typeof indexedDB !== "undefined") return new IdbStore();
  } catch {}
  return new MemoryStore();
}
