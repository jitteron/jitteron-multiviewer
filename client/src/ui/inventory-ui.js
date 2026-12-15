// Inventory window: folder tree with lazy loading, name/type/recent/worn
// filters, double-click default actions and a context menu per item/folder.
import { Floater, popupMenu, prompt, confirmBox } from "./floater.js";
import { ASSET, FOLDER, WEARABLE_NAMES, itemKind } from "../session/inventory.js";
import { openAssetEditor } from "./asset-editor.js";
import { textureCanvas } from "./texture-image.js";

/** What is being dragged from the inventory (also read by the 3D view's drop handler). */
export const dragState = { current: null };
const DND_TYPE = "application/x-jv-inventory";

const KIND_BADGE = {
  texture: "🖼", snapshot: "📷", sound: "🔊", callingcard: "👤", landmark: "📍", clothing: "👕", object: "📦", notecard: "📝",
  script: "📜", bodypart: "🧍", animation: "🏃", gesture: "👋", settings: "🌤", material: "🎨", mesh: "◆", link: "🔗", other: "•",
};
const TYPE_FILTERS = [
  ["", "All types"], ["animation", "Animations"], ["bodypart", "Body parts"], ["callingcard", "Calling cards"], ["clothing", "Clothing"],
  ["gesture", "Gestures"], ["landmark", "Landmarks"], ["material", "Materials"], ["notecard", "Notecards"], ["object", "Objects"],
  ["script", "Scripts"], ["settings", "Settings"], ["snapshot", "Snapshots"], ["sound", "Sounds"], ["texture", "Textures"],
];

export class InventoryUI {
  constructor({ agent, world, chat, toast }) {
    this.agent = agent;
    this.inv = agent.inventory;
    this.world = world;
    this.chat = chat;
    this.toast = toast;
    this.open = new Set([this.inv.root]);
    this.f = new Floater("inventory", "Inventory", { width: 420, height: 560, left: 12, top: 56 });
    this.f.body.innerHTML = `
      <div class="inv-tools">
        <input type="search" class="inv-filter" placeholder="Filter by name…" />
        <select class="inv-type"></select>
      </div>
      <div class="inv-tools small">
        <label class="check"><input type="checkbox" class="inv-recent" /> Recent</label>
        <label class="check"><input type="checkbox" class="inv-worn" /> Worn</label>
        <span class="inv-status muted"></span>
        <button class="inv-new" title="New folder in My Inventory">+ Folder</button>
      </div>
      <ul class="inv-tree" role="tree"></ul>`;
    const $ = (s) => this.f.body.querySelector(s);
    this.tree = $(".inv-tree");
    this.status = $(".inv-status");
    this.filterEl = $(".inv-filter");
    this.typeEl = $(".inv-type");
    for (const [v, l] of TYPE_FILTERS) this.typeEl.append(new Option(l, v));
    let ft = null;
    this.filterEl.oninput = () => {
      clearTimeout(ft);
      ft = setTimeout(() => this.applyFilter(), 250);
    };
    this.typeEl.onchange = () => this.applyFilter();
    $(".inv-recent").onchange = (e) => {
      this.recent = e.target.checked;
      this.applyFilter();
    };
    $(".inv-worn").onchange = (e) => {
      this.wornOnly = e.target.checked;
      this.applyFilter();
    };
    $(".inv-new").onclick = () => this.newFolder(this.inv.root);
    this.f.onShow = () => {
      this.ensureLoaded(this.inv.root);
      this.render();
    };
    this.inv.onChange(() => this.f.open && this.render());
    agent.on("inventory-offer", (im) => this.offer(im));
    // the play / stop buttons of animations follow what our avatar plays
    agent.on("avatar-animation", (id) => id === agent.agentId && this.f.open && this.updatePlayButtons());
  }

  toggle() {
    if (this.f.open) return this.f.toggle();
    if (this.agent.rlv && !this.agent.rlv.canShowInventory()) return this.toast("Inventory", "Your inventory is hidden at the moment (RLV).");
    this.f.toggle();
  }

  get filtering() {
    return !!(this.filterEl.value.trim() || this.typeEl.value || this.recent || this.wornOnly);
  }

  async applyFilter() {
    if (this.filtering && !this.fullyLoaded) {
      this.status.textContent = "Loading inventory…";
      this.render();
      await this.inv.fetchTree(this.inv.root, 2000);
      this.fullyLoaded = true;
      this.status.textContent = "";
    }
    this.render();
  }

  ensureLoaded(id) {
    const f = this.inv.folders.get(id);
    if (f && !f.loaded && !f.loading) {
      this.inv.fetch(id).catch((e) => (this.status.textContent = e.message));
    }
  }

  matches(it) {
    const q = this.filterEl.value.trim().toLowerCase();
    if (q && !it.name.toLowerCase().includes(q)) return false;
    const t = this.typeEl.value;
    if (t && itemKind(this.inv.resolve(it)) !== t) return false;
    if (this.recent && it.created < this.inv.loginTime - 24 * 3600) return false;
    if (this.wornOnly && !this.inv.isWorn(it)) return false;
    return true;
  }

  render() {
    const scroll = this.tree.scrollTop;
    this.tree.innerHTML = "";
    if (this.filtering) this.renderFlat();
    else {
      for (const root of [this.inv.root, this.inv.libRoot]) if (root) this.renderFolder(root, this.tree, 0);
    }
    this.tree.scrollTop = scroll;
  }

  renderFlat() {
    const rows = [];
    for (const it of this.inv.items.values()) {
      if (it.parent === this.inv.cof) continue;
      if (this.matches(it)) rows.push(it);
    }
    rows.sort(newestFirst);
    if (!rows.length) this.tree.innerHTML = `<li class="empty muted">No matching items</li>`;
    for (const it of rows.slice(0, 1500)) this.tree.append(this.itemRow(it, 0, true));
  }

  sortedChildren(id) {
    const k = this.inv.kids(id);
    const folders = [...k.folders].map((f) => this.inv.folders.get(f)).filter(Boolean);
    // system folders first (as in the desktop viewer), then alphabetical
    folders.sort((a, b) => (a.type >= 0 && b.type < 0 ? -1 : a.type < 0 && b.type >= 0 ? 1 : a.name.localeCompare(b.name)));
    // items newest first (folders have no date in Second Life: they stay by name)
    const items = [...k.items].map((i) => this.inv.items.get(i)).filter(Boolean).sort(newestFirst);
    return { folders, items };
  }

  renderFolder(id, parentEl, depth) {
    const f = this.inv.folders.get(id);
    if (!f) return;
    const li = document.createElement("li");
    li.className = "inv-folder";
    const open = this.open.has(id);
    const row = document.createElement("div");
    row.className = "inv-row";
    row.style.paddingLeft = `${depth * 14 + 4}px`;
    row.innerHTML = `<span class="twisty">${open ? "▾" : "▸"}</span><span class="icon">${open ? "📂" : "📁"}</span><span class="label"></span>`;
    row.querySelector(".label").textContent = f.name + (f.loading ? " (loading…)" : "");
    row.onclick = () => {
      if (this.open.has(id)) this.open.delete(id);
      else {
        this.open.add(id);
        this.ensureLoaded(id);
      }
      this.render();
    };
    row.oncontextmenu = (e) => {
      e.preventDefault();
      this.folderMenu(e.clientX, e.clientY, f);
    };
    this.makeDraggable(row, { kind: "folder", id });
    this.makeDropTarget(row, id);
    li.append(row);
    if (open) {
      const ul = document.createElement("ul");
      const { folders, items } = this.sortedChildren(id);
      for (const c of folders) this.renderFolder(c.id, ul, depth + 1);
      for (const it of items) ul.append(this.itemRow(it, depth + 1));
      if (f.loaded && !folders.length && !items.length) ul.innerHTML = `<li class="empty muted" style="padding-left:${(depth + 1) * 14 + 22}px">(empty)</li>`;
      li.append(ul);
    }
    parentEl.append(li);
  }

  itemRow(it, depth, withPath = false) {
    const li = document.createElement("li");
    const row = document.createElement("div");
    row.className = "inv-row";
    row.style.paddingLeft = `${depth * 14 + 22}px`;
    const target = this.inv.resolve(it);
    const kind = itemKind(target);
    const worn = this.inv.isWorn(it);
    let label = it.name;
    if (worn) label += kind === "object" ? " (attached)" : " (worn)";
    if (it.type === ASSET.LINK) label += " 🔗";
    row.innerHTML = `<span class="icon">${KIND_BADGE[kind] || "•"}</span><span class="label"></span>${withPath ? `<span class="path muted"></span>` : ""}<span class="date muted"></span>`;
    row.querySelector(".label").textContent = label;
    if (withPath) row.querySelector(".path").textContent = this.pathOf(it.parent);
    const when = it.created || target.created;
    row.querySelector(".date").textContent = shortDate(when);
    if (kind === "animation" && target.assetId) {
      // play it on our avatar, or stop it while it plays
      const b = document.createElement("button");
      b.className = "inv-play";
      b.dataset.anim = target.assetId;
      b.onclick = (e) => {
        e.stopPropagation();
        const start = !this.isPlaying(target.assetId);
        this.inv.playAnimation(target, start);
        this.setPlayButton(b, start); // the grid confirms (or not) with the avatar's animation list
      };
      b.ondblclick = (e) => e.stopPropagation();
      this.setPlayButton(b, this.isPlaying(target.assetId));
      row.querySelector(".date").before(b);
    }
    if (worn) row.classList.add("worn");
    row.title = `${it.desc || ""}${it.desc ? "\n" : ""}${when ? `Acquired ${new Date(when * 1000).toLocaleString()}\n` : ""}${perms(it)}`;
    row.ondblclick = () => this.defaultAction(it);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      this.itemMenu(e.clientX, e.clientY, it);
    };
    this.makeDraggable(row, { kind: "item", id: it.id });
    this.makeDropTarget(row, it.parent);
    li.append(row);
    return li;
  }

  isPlaying(assetId) {
    return (this.agent.animations.get(this.agent.agentId) || []).includes(assetId);
  }

  setPlayButton(b, playing) {
    b.textContent = playing ? "■" : "▶";
    b.title = playing ? "Stop this animation" : "Play this animation on your avatar";
    b.classList.toggle("playing", playing);
  }

  updatePlayButtons() {
    for (const b of this.tree.querySelectorAll(".inv-play")) this.setPlayButton(b, this.isPlaying(b.dataset.anim));
  }

  // ---- drag and drop ---------------------------------------------------------------
  makeDraggable(row, payload) {
    const src = payload.kind === "item" ? this.inv.items.get(payload.id) : this.inv.folders.get(payload.id);
    // library items can be dragged out (to wear/rez), system folders cannot move
    if (payload.kind === "folder" && (src?.type !== FOLDER.NONE && src?.type !== FOLDER.OUTFIT)) return;
    row.draggable = true;
    row.addEventListener("dragstart", (e) => {
      dragState.current = payload;
      e.dataTransfer.setData(DND_TYPE, JSON.stringify(payload));
      e.dataTransfer.setData("text/plain", src?.name || "");
      e.dataTransfer.effectAllowed = "copyMove"; // move within the inventory, copy onto the world
    });
    row.addEventListener("dragend", () => {
      dragState.current = null;
      for (const r of this.tree.querySelectorAll(".drop")) r.classList.remove("drop");
    });
  }

  makeDropTarget(row, folderId) {
    const ok = () => {
      const d = dragState.current;
      const target = this.inv.folders.get(folderId);
      if (!d || !target || target.library) return false;
      if (d.kind === "folder") return d.id !== folderId && !this.inv.isUnder(folderId, d.id);
      const it = this.inv.items.get(d.id);
      return it && it.parent !== folderId && !it.library;
    };
    row.addEventListener("dragover", (e) => {
      if (!ok()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      row.classList.add("drop");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop"));
    row.addEventListener("drop", (e) => {
      row.classList.remove("drop");
      if (!ok()) return;
      e.preventDefault();
      const d = dragState.current;
      dragState.current = null;
      if (d.kind === "folder") this.inv.moveFolder(d.id, folderId);
      else this.inv.moveItem(d.id, folderId);
      this.open.add(folderId);
      this.render();
    });
  }

  pathOf(id) {
    const parts = [];
    for (let f = this.inv.folders.get(id); f && f.id !== this.inv.root; f = this.inv.folders.get(f.parent)) parts.unshift(f.name);
    return parts.join(" / ");
  }

  // ---- actions -----------------------------------------------------------------
  run(p) {
    Promise.resolve()
      .then(p)
      .catch((e) => this.toast("Inventory", e.message || String(e)));
  }

  defaultAction(it) {
    const t = this.inv.resolve(it);
    switch (itemKind(t)) {
      case "clothing":
      case "bodypart":
      case "object":
        return this.run(() => (this.inv.isWorn(it) && t.type !== ASSET.BODYPART ? this.inv.takeOff([t]) : this.inv.wear([t])));
      case "landmark":
        return this.inv.teleportToLandmark(t);
      case "animation":
        return this.inv.playAnimation(t, true);
      case "texture":
      case "snapshot":
        return this.previewTexture(t);
      case "notecard":
      case "script":
        return this.openText(t);
      default:
        return this.properties(t);
    }
  }

  itemMenu(x, y, it) {
    const t = this.inv.resolve(it);
    const kind = itemKind(t);
    const worn = this.inv.isWorn(it);
    const items = [];
    if (kind === "clothing" || kind === "bodypart") {
      if (!worn) items.push({ label: "Wear", fn: () => this.run(() => this.inv.wear([t], { replace: true })) });
      if (!worn && kind === "clothing") items.push({ label: "Add", fn: () => this.run(() => this.inv.wear([t], { replace: false })) });
      if (worn && kind === "clothing") items.push({ label: "Take off", fn: () => this.run(() => this.inv.takeOff([t])) });
    }
    if (kind === "object") {
      if (!worn) {
        items.push({ label: "Wear", fn: () => this.run(() => this.inv.wear([t], { replace: true })) });
        items.push({ label: "Add", fn: () => this.run(() => this.inv.wear([t], { replace: false })) });
        items.push({ label: "Attach to…", fn: () => this.attachTo(t) });
        items.push({ label: "Rez in world", fn: () => this.inv.rez(t), disabled: it.library });
      } else items.push({ label: "Detach", fn: () => this.run(() => this.inv.takeOff([t])) });
    }
    if (kind === "landmark") items.push({ label: "Teleport", fn: () => this.inv.teleportToLandmark(t) });
    if (kind === "animation") {
      if (this.isPlaying(t.assetId)) items.push({ label: "Stop", fn: () => this.inv.playAnimation(t, false) });
      else items.push({ label: "Play in world", fn: () => this.inv.playAnimation(t, true) });
    }
    if (kind === "texture" || kind === "snapshot") items.push({ label: "Open", fn: () => this.previewTexture(t) });
    if (kind === "notecard" || kind === "script") items.push({ label: "Open", fn: () => this.openText(t) });
    if (kind === "gesture") items.push({ label: "Activate", fn: () => this.run(() => this.inv.wear([t])) });
    items.push({ label: "Properties", fn: () => this.properties(t) });
    if (!it.library) {
      items.push("-");
      items.push({ label: "Give to…", fn: () => this.giveTo(it) });
      items.push({ label: "Rename", fn: () => this.rename(it) });
      items.push({ label: "Delete", fn: () => this.run(() => this.inv.deleteItem(it.id)) });
    }
    if ((t.ownerMask & 0xe000) === 0xe000 && t.assetId) items.push({ label: "Copy asset UUID", fn: () => navigator.clipboard?.writeText(t.assetId) });
    popupMenu(x, y, it.name, items);
  }

  folderMenu(x, y, f) {
    const items = [];
    const lib = f.library;
    if (!lib && f.id !== this.inv.root && f.type !== FOLDER.TRASH) {
      items.push({ label: "Replace current outfit", fn: () => this.run(() => this.inv.wearOutfit(f.id, { replace: true })) });
      items.push({ label: "Add to current outfit", fn: () => this.run(() => this.inv.wearOutfit(f.id, { replace: false })) });
      items.push({ label: "Take off items", fn: () => this.run(() => this.inv.takeOffOutfit(f.id)) });
      items.push("-");
    }
    items.push({ label: "Refresh", fn: () => this.run(() => this.inv.fetch(f.id, true)) });
    if (!lib) {
      items.push({ label: "New folder", fn: () => this.newFolder(f.id) });
      if (f.type === FOLDER.NONE || f.type === FOLDER.OUTFIT) {
        items.push({ label: "Rename", fn: () => this.renameFolder(f) });
        items.push({ label: "Delete", fn: () => this.run(() => this.inv.deleteFolder(f.id)) });
      }
      if (f.type === FOLDER.TRASH) items.push({ label: "Empty Trash", fn: async () => (await confirmBox("Permanently delete everything in Trash?", { ok: "Empty Trash" })) && this.inv.emptyTrash() });
    }
    popupMenu(x, y, f.name, items);
  }

  async attachTo(it) {
    // without 3D graphics the avatar files load the first time they're needed
    await this.world.character.load?.().catch(() => {});
    const pts = this.world.character.attachPoints || {};
    const choices = Object.entries(pts)
      .filter(([, p]) => !p.hud)
      .map(([id, p]) => [id, p.name])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const v = await prompt(`Attach "${it.name}" to`, "", { choices });
    if (v) this.inv.attach(it, Number(v), true);
  }

  async giveTo(it) {
    const people = new Map();
    for (const f of this.agent.friends.values()) people.set(f.id, this.agent.nameOf(f.id));
    for (const r of this.agent.regions.values()) for (const c of r.coarse) if (c.id && c.id !== this.agent.agentId) people.set(c.id, this.agent.nameOf(c.id));
    if (!people.size) return this.toast("Give", "Nobody to give to: no friends or nearby avatars.");
    const v = await prompt(`Give "${it.name}" to`, "", { choices: [...people].sort((a, b) => a[1].localeCompare(b[1])) });
    if (!v) return;
    this.run(() => {
      this.inv.give(v, it);
      this.chat.system(`Offered "${it.name}" to ${this.agent.nameOf(v)}.`);
    });
  }

  async rename(it) {
    const v = await prompt("Rename item", it.name);
    if (v && v !== it.name) this.run(() => this.inv.rename(it, v));
  }

  async renameFolder(f) {
    const v = await prompt("Rename folder", f.name);
    if (v && v !== f.name) this.inv.renameFolder(f.id, v);
  }

  async newFolder(parent) {
    const v = await prompt("New folder name", "New Folder");
    if (!v) return;
    this.inv.createFolder(parent, v);
    this.open.add(parent);
    this.render();
  }

  properties(it) {
    const lines = [
      `Type: ${itemKind(it)}${it.type === ASSET.CLOTHING || it.type === ASSET.BODYPART ? ` (${WEARABLE_NAMES[it.flags & 0xff] || "?"})` : ""}`,
      it.desc ? `Description: ${it.desc}` : null,
      `Creator: ${this.agent.nameOf(it.creator)}`,
      `Owner: ${this.agent.nameOf(it.owner)}`,
      `Acquired: ${it.created ? new Date(it.created * 1000).toLocaleString() : "?"}`,
      `Permissions: ${perms(it)}`,
    ].filter(Boolean);
    this.toast(it.name, lines.join("\n"));
  }

  /** Notecards and scripts, unless RLV keeps them closed (@viewnote, @viewscript). */
  openText(it) {
    const rlv = this.agent.rlv;
    const script = itemKind(it) === "script";
    if (rlv && !(script ? rlv.canViewScript() : rlv.canViewNotecard())) return this.toast(it.name, `You can't open ${script ? "scripts" : "notecards"} at the moment (RLV).`);
    return openAssetEditor({ agent: this.agent, item: it, toast: this.toast });
  }

  previewTexture(it) {
    if (this.agent.rlv && !this.agent.rlv.canViewTexture()) return this.toast(it.name, "You can't open textures at the moment (RLV).");
    const e = this.world.assets.texture(it.assetId, {
      keepPixels: true,
      priority: 0,
      onReady: (te) => showImage(it.name, te),
    });
    if (e.state === "ready" && e.pixels) showImage(it.name, e);
  }

  offer(im) {
    const fromObject = im.dialog === 9;
    const what = im.text || "an item";
    this.toast(fromObject ? `${im.fromName} (object)` : im.fromName, `offers you: ${what}`, [
      { label: "Keep", primary: true, fn: () => this.inv.answerOffer(im, true) },
      { label: "Discard", fn: () => this.inv.answerOffer(im, false) },
    ], 120000);
  }
}

function perms(it) {
  const p = (m) => `${m & 0x4000 ? "Modify " : ""}${m & 0x8000 ? "Copy " : ""}${m & 0x2000 ? "Transfer" : ""}`.trim() || "none";
  return `you: ${p(it.ownerMask)} · next owner: ${p(it.nextOwnerMask)}`;
}

function showImage(title, te) {
  if (!te.pixels) return;
  const c = textureCanvas(te);
  const wrap = document.createElement("div");
  wrap.className = "modal";
  wrap.innerHTML = `<div class="card preview"><h3></h3><div class="img"></div><p class="muted small"></p><div class="row"><button class="primary">Close</button></div></div>`;
  wrap.querySelector("h3").textContent = title;
  wrap.querySelector(".img").append(c);
  wrap.querySelector("p").textContent = `${te.width} × ${te.height}`;
  wrap.querySelector("button").onclick = () => wrap.remove();
  wrap.onclick = (e) => e.target === wrap && wrap.remove();
  document.body.append(wrap);
}

/** Newest first (the date the item was made or came to you), then by name. */
export function newestFirst(a, b) {
  return (b.created || 0) - (a.created || 0) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
}

/** A date for an inventory row: the time today, day and month this year, else with the year. */
export function shortDate(secs, now = new Date()) {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
