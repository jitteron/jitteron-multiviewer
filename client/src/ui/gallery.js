// The gallery: the pictures taken and videos recorded of the 3D view, of every
// account, in one window. They are kept where the chat logs are (gallery/,
// chatlog/store.js). A grid, newest first, of one account or all and of
// pictures, videos or both; a click opens one: a picture large, a video in a
// player, with the next and previous a key away.
import { Floater, confirmBox } from "./floater.js";
import { saveFile } from "../net/platform.js";
import { DesktopStore, FolderStore } from "../chatlog/store.js";
import { kindOf, takenAt } from "../gallery/media.js";

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
}
const button = (label, onclick, props = {}) => el("button", { type: "button", textContent: label, onclick, ...props });
const when = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
const day = (ms) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "full" });
const sizeText = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const keyOf = (f) => `${f.account}\u0000${f.file}`;
const MAX_THUMBS = 300; // pictures kept loaded for the grid

export class GalleryUI {
  /**
   * @param logger        chatlog/logger.js: where the files are
   * @param capture       gallery/capture.js: picture format and video settings
   * @param openSettings  () => Settings at its Chat logs tab (where the folder is chosen)
   * @param toast         (title, text)
   */
  constructor({ logger, capture, openSettings, toast }) {
    this.logger = logger;
    this.capture = capture;
    this.openSettings = openSettings;
    this.toast = toast;
    this.f = new Floater("gallery", "Gallery", { width: 900, height: 640 });
    this.f.el.classList.add("workspace");
    this.files = [];
    this.account = "";
    this.kind = ""; // "" | picture | video
    this.open = null; // the file shown large
    this.urls = new Map(); // key -> object URL of a picture in the grid
    this.viewUrl = null;
    this.f.body.append(
      (this.where = el("div", { className: "ch-where small" })),
      (this.bar = el("div", { className: "row ch-bar gal-bar" },
        (this.kindSel = el("select", { title: "Show pictures, videos or both" })),
        (this.accountSel = el("select", { title: "Show one account, or all" })),
        (this.count = el("span", { className: "muted small grow" })),
        el("label", { className: "gal-opt small", title: "The file format of new pictures: JPEG is small, PNG keeps every pixel" }, "Pictures as ",
          (this.formatSel = el("select", {}, new Option("JPEG", "jpeg"), new Option("PNG", "png")))),
        el("label", { className: "check small", title: "Record the in-world sounds with a video (not parcel music or media)" },
          (this.soundBox = el("input", { type: "checkbox" })), " Sound in videos"),
      )),
      (this.grid = el("div", { className: "gal-grid" })),
      (this.view = el("div", { className: "gal-view", hidden: true, tabIndex: 0 })),
    );
    this.kindSel.append(new Option("Pictures and videos", ""), new Option("Pictures", "picture"), new Option("Videos", "video"));
    this.kindSel.onchange = () => ((this.kind = this.kindSel.value), this.renderGrid());
    this.accountSel.onchange = () => ((this.account = this.accountSel.value), this.renderGrid());
    this.formatSel.onchange = () => capture.update({ format: this.formatSel.value });
    this.soundBox.onchange = () => capture.update({ sound: this.soundBox.checked });
    this.view.onkeydown = (e) => {
      if (e.target.closest("video") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return; // the player's own seeking
      if (e.key === "ArrowLeft") this.step(-1);
      else if (e.key === "ArrowRight") this.step(1);
      else if (e.key === "Escape" || e.key === "Backspace") this.close();
      else if (e.key === "Delete") this.remove(this.open);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // pictures load as they scroll into view
    this.seen = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) this.loadThumb(en.target);
    }, { root: this.grid, rootMargin: "300px" });
    this.f.onShow = () => this.refresh();
    // closed, by its button or by another window taking the centre pane: stop a video, give memory back
    new MutationObserver(() => {
      if (!this.f.el.hidden) return;
      this.close();
      this.dropUrls();
    }).observe(this.f.el, { attributes: true, attributeFilter: ["hidden"] });
  }

  toggle() {
    this.f.toggle();
  }

  /** Show the gallery, at one account's files if given. */
  show(account = "") {
    this.account = account;
    this.f.show();
  }

  /** A file was saved (gallery/capture.js): show it when the window is open. */
  added() {
    if (this.f.open) this.refresh();
  }

  dropUrls() {
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
  }

  async refresh() {
    this.formatSel.value = this.capture.config.format;
    this.soundBox.checked = !!this.capture.config.sound;
    this.renderWhere();
    try {
      const store = await this.logger.store();
      const files = await store.listMedia();
      this.files = files
        .filter((f) => kindOf(f.file))
        .map((f) => ({ ...f, kind: kindOf(f.file), taken: takenAt(f.file) ?? f.modified }))
        .sort((a, b) => b.taken - a.taken || b.file.localeCompare(a.file));
    } catch (e) {
      this.files = [];
      this.grid.replaceChildren(el("p", { className: "muted gal-empty", textContent: `Could not read the gallery: ${e.message || e}` }));
      return;
    }
    const accounts = [...new Set(this.files.map((f) => f.account))].sort((a, b) => a.localeCompare(b));
    this.accountSel.replaceChildren(new Option("All accounts", ""), ...accounts.map((a) => new Option(a, a)));
    this.accountSel.value = accounts.includes(this.account) ? this.account : "";
    this.account = this.accountSel.value;
    this.accountSel.hidden = accounts.length < 2;
    // pictures that are gone give their memory back
    const have = new Set(this.files.map(keyOf));
    for (const [k, u] of this.urls) if (!have.has(k)) (URL.revokeObjectURL(u), this.urls.delete(k));
    this.renderGrid();
    if (this.open && !have.has(keyOf(this.open))) this.close();
  }

  /** Where the files are, and the ways to get to them. */
  async renderWhere() {
    const store = await this.logger.store().catch(() => null);
    const parts = [el("span", { textContent: "Pictures and videos are kept with the chat logs, in " }), el("b", { textContent: store?.describe() || "?" })];
    const actions = [];
    if (store instanceof DesktopStore) actions.push(button("Open folder", () => store.reveal(this.account || null).catch((e) => this.toast("Gallery", e.message || String(e)))));
    if (store instanceof FolderStore && this.logger.needsAccess) {
      parts.push(el("span", { className: "ch-warn", textContent: " · the browser needs your permission to use the folder again" }));
      actions.push(button("Allow access", () => this.logger.regainAccess().then(() => this.refresh()), { className: "primary" }));
    }
    actions.push(button("Change folder…", () => this.openSettings()));
    this.where.replaceChildren(el("span", { className: "ch-where-text" }, ...parts), el("span", { className: "row actions" }, ...actions));
  }

  shown() {
    return this.files.filter((f) => (!this.account || f.account === this.account) && (!this.kind || f.kind === this.kind));
  }

  // ---- the grid ---------------------------------------------------------------------------
  renderGrid() {
    this.seen.disconnect();
    const files = this.shown();
    const pics = files.filter((f) => f.kind === "picture").length;
    const vids = files.length - pics;
    this.count.textContent = [pics && `${pics} picture${pics === 1 ? "" : "s"}`, vids && `${vids} video${vids === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
    if (!files.length) {
      this.grid.replaceChildren(el("p", { className: "muted gal-empty", textContent: this.files.length
        ? "Nothing here for this choice."
        : "No pictures or videos yet. With 3D graphics on, 📷 takes a picture (Ctrl+Shift+S) and ⏺ records a video (Ctrl+Shift+R)." }));
      return;
    }
    const nodes = [];
    let lastDay = "";
    for (const f of files) {
      const d = day(f.taken);
      if (d !== lastDay) nodes.push(el("h4", { className: "gal-day", textContent: (lastDay = d) }));
      const tile = el("button", { type: "button", className: `gal-tile ${f.kind}`, title: `${f.file}\n${f.account} · ${when(f.taken)} · ${sizeText(f.size)}` });
      tile.file = f;
      if (f.kind === "video") tile.append(el("span", { className: "gal-play", textContent: "▶" }), el("span", { className: "gal-cap", textContent: `Video · ${sizeText(f.size)}` }));
      else if (this.urls.has(keyOf(f))) tile.append(el("img", { src: this.urls.get(keyOf(f)), alt: f.file, draggable: false }));
      else this.seen.observe(tile);
      if (!this.account) tile.append(el("span", { className: "gal-who", textContent: f.account }));
      tile.onclick = () => this.show1(f);
      nodes.push(tile);
    }
    this.grid.replaceChildren(...nodes);
  }

  async loadThumb(tile) {
    this.seen.unobserve(tile);
    const f = tile.file;
    const k = keyOf(f);
    try {
      if (!this.urls.has(k)) {
        const blob = await (await this.logger.store()).readMedia(f.account, f.file);
        if (!this.urls.has(k)) {
          // the oldest loaded go first when there are very many
          if (this.urls.size >= MAX_THUMBS) {
            const [old, u] = this.urls.entries().next().value;
            URL.revokeObjectURL(u);
            this.urls.delete(old);
          }
          this.urls.set(k, URL.createObjectURL(blob));
        }
      }
      if (tile.isConnected && !tile.querySelector("img")) tile.prepend(el("img", { src: this.urls.get(k), alt: f.file, draggable: false }));
    } catch (e) {
      tile.prepend(el("span", { className: "gal-cap", textContent: "Could not load" }));
      console.warn("[gallery]", e);
    }
  }

  // ---- one picture or video ---------------------------------------------------------------
  async show1(f) {
    this.open = f;
    this.grid.hidden = this.bar.hidden = true;
    this.view.hidden = false;
    const list = this.shown();
    const i = list.findIndex((x) => keyOf(x) === keyOf(f));
    const stage = el("div", { className: "gal-stage" }, el("p", { className: "muted", textContent: "Loading…" }));
    let blob = null;
    const store = await this.logger.store();
    const head = el("div", { className: "row ch-view-head" },
      button("← Gallery", () => this.close(), { title: "Back to all pictures and videos (Esc)" }),
      el("div", { className: "ch-view-title" }, el("b", { textContent: f.file }), el("span", { className: "muted small", textContent: ` · ${f.account} · ${when(f.taken)} · ${sizeText(f.size)}` })),
      el("span", { className: "grow" }),
      button("◀", () => this.step(-1), { title: "Newer (←)", disabled: i <= 0 }),
      el("span", { className: "muted small", textContent: `${i + 1} of ${list.length}` }),
      button("▶", () => this.step(1), { title: "Older (→)", disabled: i < 0 || i >= list.length - 1 }),
      button("Download", async () => blob && this.toast("Gallery", await saveFile(f.file, new Uint8Array(await blob.arrayBuffer()), blob.type)), { title: "Save a copy in your Downloads folder" }),
      store instanceof DesktopStore && button("Show in folder", () => store.reveal(f.account).catch((e) => this.toast("Gallery", e.message || String(e)))),
      button("Delete", () => this.remove(f), { className: "danger", title: "Delete this file (Del)" }),
    );
    this.view.replaceChildren(head, stage);
    this.view.focus();
    this.dropView();
    try {
      blob = await store.readMedia(f.account, f.file);
    } catch (e) {
      if (this.open === f) stage.replaceChildren(el("p", { className: "muted", textContent: `Could not open ${f.file}: ${e.message || e}` }));
      return;
    }
    if (this.open !== f) return; // moved on meanwhile
    this.viewUrl = URL.createObjectURL(blob);
    if (f.kind === "video") {
      const v = el("video", { src: this.viewUrl, controls: true, autoplay: true, playsInline: true });
      v.onerror = () => stage.replaceChildren(el("p", { className: "muted", textContent: "This video can't be played here. Download it, or open it from its folder, to play it in another player." }));
      stage.replaceChildren(v);
    } else {
      const img = el("img", { src: this.viewUrl, alt: f.file });
      // a click switches between fitting the window and full size
      img.onclick = () => stage.classList.toggle("full");
      stage.replaceChildren(img);
    }
  }

  dropView() {
    if (this.viewUrl) URL.revokeObjectURL(this.viewUrl);
    this.viewUrl = null;
  }

  /** Back to the grid. */
  close() {
    this.open = null;
    this.view.replaceChildren(); // stops a playing video
    this.view.hidden = true;
    this.grid.hidden = this.bar.hidden = false;
    this.dropView();
  }

  step(by) {
    const list = this.shown();
    const i = this.open ? list.findIndex((x) => keyOf(x) === keyOf(this.open)) : -1;
    const next = list[i + by];
    if (i >= 0 && next) this.show1(next);
  }

  async remove(f) {
    if (!f) return;
    if (!(await confirmBox(`Delete “${f.file}”? It is removed from where it is kept and can't be brought back.`, { ok: "Delete" }))) return;
    const list = this.shown();
    const i = list.findIndex((x) => keyOf(x) === keyOf(f));
    const next = list[i + 1] || list[i - 1] || null;
    const wasOpen = !!this.open && keyOf(this.open) === keyOf(f);
    try {
      await (await this.logger.store()).deleteMedia(f.account, f.file);
    } catch (e) {
      return this.toast("Gallery", `Could not delete ${f.file}: ${e.message || e}`);
    }
    await this.refresh();
    if (wasOpen && next) this.show1(this.files.find((x) => keyOf(x) === keyOf(next)) || next);
    else if (wasOpen) this.close();
  }
}
