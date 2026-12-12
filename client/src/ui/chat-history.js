// Chat history: the saved chat logs of every account, in one window. The
// conversations by account on the left (newest first), the one picked on the
// right; a search over all of them (or one account) lists the lines found, and
// a click opens the conversation at that line. Where the files are is shown,
// with a button to open the folder (desktop app) or download a file.
import { Floater } from "./floater.js";
import { saveFile } from "../net/platform.js";
import { DesktopStore, FolderStore } from "../chatlog/store.js";

const MAX_SHOWN = 20000; // lines drawn at once; a long file shows the part around what was found

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
}
const button = (label, onclick, props = {}) => el("button", { type: "button", textContent: label, onclick, ...props });
const when = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
const sizeText = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const title = (file) => file.replace(/\.txt$/i, "");

/** Text with every match of `q` (any case) marked. */
function marked(text, q) {
  if (!q) return [document.createTextNode(text)];
  const out = [];
  const low = text.toLowerCase();
  let i = 0;
  for (;;) {
    const j = low.indexOf(q, i);
    if (j < 0) break;
    if (j > i) out.push(document.createTextNode(text.slice(i, j)));
    out.push(el("mark", { textContent: text.slice(j, j + q.length) }));
    i = j + q.length;
  }
  if (i < text.length) out.push(document.createTextNode(text.slice(i)));
  return out;
}

export class ChatHistoryUI {
  /**
   * @param logger        chatlog/logger.js
   * @param openSettings  () => Settings at its Chat logs tab
   * @param toast         (title, text)
   */
  constructor({ logger, openSettings, toast }) {
    this.logger = logger;
    this.openSettings = openSettings;
    this.toast = toast;
    this.f = new Floater("chat-history", "Chat history", { width: 900, height: 640 });
    this.f.el.classList.add("workspace");
    this.files = [];
    this.open = null; // { account, file, line }
    this.query = "";
    this.account = "";
    this.f.body.append(
      (this.where = el("div", { className: "ch-where small" })),
      el("div", { className: "row ch-bar" },
        (this.search = el("input", { type: "search", placeholder: "Search all saved chats…", spellcheck: false })),
        (this.accountSel = el("select", { title: "Search and list one account, or all" })),
      ),
      el("div", { className: "ch-split" },
        (this.listEl = el("ul", { className: "list ch-list" })),
        el("div", { className: "ch-view" },
          (this.viewHead = el("div", { className: "row ch-view-head" })),
          (this.viewBody = el("div", { className: "ch-lines" })),
        ),
      ),
    );
    let t = null;
    this.search.oninput = () => {
      clearTimeout(t);
      t = setTimeout(() => this.runSearch(), 300);
    };
    this.search.onkeydown = (e) => e.key === "Enter" && (clearTimeout(t), this.runSearch());
    this.accountSel.onchange = () => {
      this.account = this.accountSel.value;
      this.query ? this.runSearch() : this.renderList();
    };
    this.f.onShow = () => this.refresh();
  }

  toggle() {
    this.f.toggle();
    if (this.f.open) this.search.focus();
  }

  /** Show the history, at one account's files if given. */
  show(account = "") {
    this.account = account;
    this.f.show();
  }

  async refresh() {
    this.renderWhere();
    try {
      const store = await this.logger.store();
      this.files = (await store.list()).sort((a, b) => b.modified - a.modified);
    } catch (e) {
      this.files = [];
      this.listEl.replaceChildren(el("li", { className: "empty", textContent: `Could not read the chat logs: ${e.message || e}` }));
      return;
    }
    const accounts = [...new Set(this.files.map((f) => f.account))].sort((a, b) => a.localeCompare(b));
    this.accountSel.replaceChildren(new Option("All accounts", ""), ...accounts.map((a) => new Option(a, a)));
    this.accountSel.value = accounts.includes(this.account) ? this.account : "";
    this.account = this.accountSel.value;
    if (this.query) await this.runSearch();
    else this.renderList();
    if (this.open) this.openFile(this.open.account, this.open.file, this.open.line);
    else this.renderView(null);
  }

  /** Where the logs are, whether saving is on, and the ways to get to them. */
  async renderWhere() {
    const c = this.logger.config;
    const store = await this.logger.store().catch(() => null);
    const parts = [el("span", { textContent: c.enabled ? "Saving chats to " : "Saving chats is off. Saved chats are in " }), el("b", { textContent: store?.describe() || "?" })];
    const actions = [];
    if (store instanceof DesktopStore) actions.push(button("Open folder", () => store.reveal().catch((e) => this.toast("Chat history", e.message || String(e)))));
    if (store instanceof FolderStore && this.logger.needsAccess) {
      parts.push(el("span", { className: "ch-warn", textContent: " · the browser needs your permission to write there again" }));
      actions.push(button("Allow access", () => this.logger.regainAccess().then(() => this.refresh()), { className: "primary" }));
    }
    actions.push(button(c.enabled ? "Settings…" : "Turn on…", () => this.openSettings()));
    this.where.replaceChildren(el("span", { className: "ch-where-text" }, ...parts), el("span", { className: "row actions" }, ...actions));
  }

  shownFiles() {
    return this.files.filter((f) => !this.account || f.account === this.account);
  }

  // ---- the list: conversations, or what the search found ----------------------------------
  renderList() {
    const files = this.shownFiles();
    if (!files.length) {
      this.listEl.replaceChildren(el("li", { className: "empty", textContent: this.files.length ? "No chats saved for this account." : "No chats saved yet." }));
      return;
    }
    const byAccount = new Map();
    for (const f of files) {
      if (!byAccount.has(f.account)) byAccount.set(f.account, []);
      byAccount.get(f.account).push(f);
    }
    const rows = [];
    for (const [account, list] of byAccount) {
      if (!this.account) rows.push(el("li", { className: "ch-account", textContent: account }));
      for (const f of list) {
        const li = el("li", { tabIndex: 0, className: `ch-file${this.open?.account === f.account && this.open?.file === f.file ? " sel" : ""}` },
          el("span", { className: "name", textContent: title(f.file) }),
          el("span", { className: "dist", textContent: when(f.modified), title: sizeText(f.size) }),
        );
        li.onclick = () => this.openFile(f.account, f.file);
        li.onkeydown = (e) => e.key === "Enter" && this.openFile(f.account, f.file);
        rows.push(li);
      }
    }
    this.listEl.replaceChildren(...rows);
  }

  async runSearch() {
    this.query = this.search.value.trim().toLowerCase();
    if (!this.query) return this.renderList();
    this.listEl.replaceChildren(el("li", { className: "empty", textContent: "Searching…" }));
    const q = this.query;
    let hits;
    try {
      const store = await this.logger.store();
      hits = await store.search(q, 1000);
    } catch (e) {
      this.listEl.replaceChildren(el("li", { className: "empty", textContent: `Search failed: ${e.message || e}` }));
      return;
    }
    if (q !== this.query) return; // typed on meanwhile
    hits = hits.filter((h) => !this.account || h.account === this.account);
    if (!hits.length) {
      this.listEl.replaceChildren(el("li", { className: "empty", textContent: "Nothing found." }));
      return;
    }
    const rows = [el("li", { className: "ch-account", textContent: `${hits.length >= 1000 ? "1000+" : hits.length} line${hits.length === 1 ? "" : "s"} found` })];
    for (const h of hits) {
      const li = el("li", { tabIndex: 0, className: "ch-hit" },
        el("div", { className: "ch-hit-where small", textContent: `${h.account} · ${title(h.file)}` }),
        el("div", { className: "ch-hit-text" }, ...marked(h.text, q)),
      );
      li.onclick = () => {
        for (const x of this.listEl.querySelectorAll(".sel")) x.classList.remove("sel");
        li.classList.add("sel");
        this.openFile(h.account, h.file, h.line);
      };
      rows.push(li);
    }
    this.listEl.replaceChildren(...rows);
  }

  // ---- one conversation -------------------------------------------------------------------
  async openFile(account, file, line = null) {
    this.open = { account, file, line };
    if (!this.query) this.renderList();
    this.renderView({ account, file }, null);
    try {
      const text = await (await this.logger.store()).read(account, file);
      if (this.open?.account !== account || this.open?.file !== file) return;
      this.renderView({ account, file }, text, line);
    } catch (e) {
      this.viewBody.replaceChildren(el("p", { className: "muted", textContent: `Could not read ${file}: ${e.message || e}` }));
    }
  }

  renderView(f, text = null, line = null, whole = false) {
    if (!f) {
      this.viewHead.replaceChildren(el("span", { className: "muted", textContent: "Pick a conversation, or search." }));
      this.viewBody.replaceChildren();
      return;
    }
    const store = this.logger.storePromise;
    this.viewHead.replaceChildren(
      el("div", { className: "ch-view-title" }, el("b", { textContent: title(f.file) }), el("span", { className: "muted small", textContent: ` · ${f.account}` })),
      el("span", { className: "grow" }),
      button("Download", async () => {
        const t = text ?? (await (await this.logger.store()).read(f.account, f.file));
        this.toast("Chat history", await saveFile(f.file, new TextEncoder().encode(t), "text/plain"));
      }, { disabled: text === null }),
      button("Copy", () => navigator.clipboard?.writeText(text || "").then(() => this.toast("Chat history", "Copied the conversation"), () => {}), { disabled: text === null }),
    );
    store?.then((s) => s instanceof DesktopStore && this.viewHead.append(button("Show in folder", () => s.reveal(f.account).catch((e) => this.toast("Chat history", e.message || String(e))))));
    if (text === null) {
      this.viewBody.replaceChildren(el("p", { className: "muted", textContent: "Loading…" }));
      return;
    }
    const lines = text.replace(/\n$/, "").split(/\r?\n/);
    let from = 0, to = lines.length;
    if (!whole && lines.length > MAX_SHOWN) {
      // a long file: the part around the line found, or its end
      const at = line ?? lines.length - 1;
      from = Math.max(0, Math.min(at - MAX_SHOWN / 2, lines.length - MAX_SHOWN));
      to = from + MAX_SHOWN;
    }
    const rows = [];
    if (from > 0 || to < lines.length) {
      rows.push(el("div", { className: "ch-more" }, `Showing lines ${from + 1}–${to} of ${lines.length}. `, button("Show the whole file", () => this.renderView(f, text, line, true))));
    }
    let target = null;
    for (let i = from; i < to; i++) {
      const row = el("div", { className: `ch-line${i === line ? " hit" : ""}` }, ...marked(lines[i], this.query));
      if (i === line) target = row;
      rows.push(row);
    }
    if (!lines.length || (lines.length === 1 && !lines[0])) rows.push(el("p", { className: "muted", textContent: "This conversation is empty." }));
    this.viewBody.replaceChildren(...rows);
    if (target) target.scrollIntoView({ block: "center" });
    else this.viewBody.scrollTop = this.viewBody.scrollHeight; // the newest at the bottom, as in chat
  }
}
