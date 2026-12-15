// Appearance window, as Firestorm's: My Outfits (wear, add, take off,
// save as a new outfit or into the worn one, rename, delete) and Wearing
// (what's on now, to take off or detach).
import { Floater, popupMenu, prompt, confirmBox } from "./floater.js";
import { ASSET, WEARABLE_NAMES } from "../session/inventory.js";
import { attachmentPointFromState } from "../world/objects.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export class OutfitsUI {
  constructor({ agent, world, toast }) {
    this.agent = agent;
    this.inv = agent.inventory;
    this.world = world;
    this.toast = toast;
    this.tab = "outfits";
    this.selected = null; // outfit folder id
    this.contents = new Map(); // outfit id -> items (loaded when selected)
    this.f = new Floater("outfits", "Appearance", { width: 380, height: 540, left: 440, top: 56 });
    this.f.body.innerHTML = `
      <div class="tabs outfit-tabs">
        <button class="tab active" data-otab="outfits">My Outfits</button>
        <button class="tab" data-otab="wearing">Wearing</button>
      </div>
      <div class="outfit-current small"></div>
      <div class="outfit-pane" data-pane="outfits">
        <input type="search" class="outfit-filter" placeholder="Filter outfits…" />
        <div class="outfit-head" hidden>
          <a href="#" class="outfit-back" title="Back to all your outfits">← All outfits</a>
          <div class="outfit-title"></div>
        </div>
        <ul class="outfit-list list"></ul>
        <div class="outfit-actions" hidden>
          <button class="primary" data-act="wear" title="Replace what you wear with this outfit">Wear</button>
          <button data-act="add" title="Put this outfit on over what you wear">Add</button>
          <button data-act="off" title="Take off what this outfit has">Take off</button>
          <button data-act="more" title="Rename or delete">⋯</button>
        </div>
      </div>
      <div class="outfit-pane" data-pane="wearing" hidden>
        <ul class="wearing-list list"></ul>
      </div>
      <div class="outfit-save">
        <button data-act="save" title="Make the worn outfit what you wear now">Save</button>
        <button data-act="saveas" title="Save what you wear as a new outfit">Save as…</button>
        <span class="outfit-status muted small"></span>
      </div>`;
    const $ = (s) => this.f.body.querySelector(s);
    this.list = $(".outfit-list");
    this.wearing = $(".wearing-list");
    this.current = $(".outfit-current");
    this.status = $(".outfit-status");
    this.filterEl = $(".outfit-filter");
    this.filterEl.oninput = () => this.render();
    this.head = $(".outfit-head");
    this.title = $(".outfit-title");
    this.actions = $(".outfit-actions");
    $(".outfit-back").onclick = (e) => {
      e.preventDefault();
      this.back();
    };
    this.f.body.querySelectorAll("[data-otab]").forEach((b) => {
      b.onclick = () => {
        this.tab = b.dataset.otab;
        this.f.body.querySelectorAll("[data-otab]").forEach((x) => x.classList.toggle("active", x === b));
        this.f.body.querySelectorAll("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== this.tab));
        this.render();
      };
    });
    this.f.body.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]");
      if (!b) return;
      const act = b.dataset.act;
      if (act === "save") return this.save();
      if (act === "saveas") return this.saveAs();
      if (act === "more") return this.more(b);
      if (!this.selected) return this.toast("Outfits", "Open an outfit first.");
      if (act === "wear") this.run("Wearing…", () => this.inv.wearOutfit(this.selected, { replace: true }));
      if (act === "add") this.run("Adding…", () => this.inv.wearOutfit(this.selected, { replace: false }));
      if (act === "off") this.run("Taking off…", () => this.inv.takeOffOutfit(this.selected));
    });
    // a click opens the outfit: only it, with what it has
    this.list.addEventListener("click", (e) => {
      const li = e.target.closest("[data-outfit]");
      if (li && !this.selected) this.select(li.dataset.outfit);
    });
    this.list.addEventListener("contextmenu", (e) => {
      const li = e.target.closest("[data-outfit]");
      if (!li) return;
      e.preventDefault();
      this.select(li.dataset.outfit);
      this.menu(e.clientX, e.clientY, li.dataset.outfit);
    });
    this.wearing.addEventListener("click", (e) => {
      const b = e.target.closest("[data-off]");
      if (!b) return;
      const it = this.inv.items.get(b.dataset.off);
      if (it) this.run(null, () => this.inv.takeOff([it]));
    });
    this.f.onShow = () => this.refresh();
    this.inv.onChange(() => this.f.open && this.render());
  }

  toggle() {
    this.f.toggle();
  }

  async refresh() {
    this.render();
    try {
      await Promise.all([this.inv.ensureCof(), this.inv.listOutfits()]);
    } catch (e) {
      this.status.textContent = e.message;
    }
    this.render();
  }

  async run(label, fn) {
    if (label) this.status.textContent = label;
    try {
      await fn();
      this.status.textContent = "";
    } catch (e) {
      this.status.textContent = "";
      this.toast("Outfits", e.message);
    }
    this.render();
  }

  /** Back from one outfit to the list of them. */
  back() {
    const id = this.selected;
    this.selected = null;
    this.render();
    this.list.querySelector(`[data-outfit="${id}"]`)?.scrollIntoView({ block: "nearest" });
  }

  async select(id) {
    this.selected = id;
    this.list.scrollTop = 0;
    this.render();
    // read again each time it is opened: it may have changed since
    let items;
    try {
      items = await this.inv.folderWearables(id);
    } catch {
      items = this.contents.get(id) || [];
    }
    this.contents.set(id, items);
    if (this.selected === id) this.render();
  }

  menu(x, y, id) {
    const f = this.inv.folders.get(id);
    if (!f) return;
    popupMenu(x, y, f.name, [
      { label: "Wear (replace)", fn: () => this.run("Wearing…", () => this.inv.wearOutfit(id, { replace: true })) },
      { label: "Add to current outfit", fn: () => this.run("Adding…", () => this.inv.wearOutfit(id, { replace: false })) },
      { label: "Take off items", fn: () => this.run("Taking off…", () => this.inv.takeOffOutfit(id)) },
      "-",
      { label: "Save what I wear into it", fn: () => this.save(id) },
      { label: "Rename", fn: () => this.rename(id) },
      { label: "Delete", fn: () => this.remove(id) },
    ]);
  }

  more(btn) {
    if (!this.selected) return this.toast("Outfits", "Open an outfit first.");
    const r = btn.getBoundingClientRect();
    this.menu(r.left, r.bottom + 4, this.selected);
  }

  async saveAs() {
    const name = await prompt("Save outfit as", this.inv.currentOutfit()?.name ? `${this.inv.currentOutfit().name} copy` : "New Outfit");
    if (!name?.trim()) return;
    this.run("Saving…", async () => {
      const id = await this.inv.saveOutfit(name.trim());
      this.contents.delete(id);
      this.select(id);
      this.toast("Outfits", `Saved "${name.trim()}" to My Outfits.`);
    });
  }

  async save(id = this.inv.currentOutfit()?.id) {
    if (!id) return this.saveAs();
    const f = this.inv.folders.get(id);
    if (!(await confirmBox(`Replace "${f?.name}" with what you're wearing now?`, { ok: "Replace" }))) return;
    this.contents.delete(id);
    await this.run("Saving…", () => this.inv.updateOutfit(id));
    if (this.selected === id) this.select(id);
  }

  async rename(id) {
    const f = this.inv.folders.get(id);
    const name = await prompt("Rename outfit", f?.name || "");
    if (name?.trim() && name.trim() !== f?.name) this.run(null, () => this.inv.renameFolder(id, name.trim()));
  }

  async remove(id) {
    const f = this.inv.folders.get(id);
    if (!(await confirmBox(`Delete the outfit "${f?.name}"? (It goes to Trash; the items it links to stay.)`, { ok: "Delete" }))) return;
    if (this.selected === id) this.selected = null;
    this.run(null, () => this.inv.deleteOutfit(id));
  }

  pointName(itemId) {
    const r = this.agent.region;
    if (!r) return "";
    for (const o of r.objects.values()) {
      if (o.parentId !== this.agent.selfLocalId || o.nameValues?.AttachItemID !== itemId) continue;
      const ap = attachmentPointFromState(o.state);
      return this.world?.character?.attachPoints?.[ap]?.name || `point ${ap}`;
    }
    return "";
  }

  render() {
    const cur = this.inv.currentOutfit();
    this.current.innerHTML = cur ? `Wearing outfit: <b>${esc(cur.name)}</b>` : `<span class="muted">Not wearing a saved outfit</span>`;
    this.f.body.querySelector('[data-act="save"]').disabled = !cur;
    if (this.tab === "outfits") this.renderOutfits(cur);
    else this.renderWearing();
  }

  renderOutfits(cur) {
    const open = this.selected && this.inv.folders.get(this.selected);
    if (this.selected && !open) this.selected = null; // deleted meanwhile
    this.filterEl.hidden = !!open;
    this.head.hidden = this.actions.hidden = !open;
    if (open) return this.renderOutfit(open, cur);
    const q = this.filterEl.value.trim().toLowerCase();
    const outfits = this.inv.myOutfits
      ? [...this.inv.kids(this.inv.myOutfits).folders].map((id) => this.inv.folders.get(id)).filter((f) => f && (!q || f.name.toLowerCase().includes(q)))
      : [];
    outfits.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    if (!outfits.length) {
      this.list.innerHTML = `<li class="muted small">${this.inv.myOutfits ? (q ? "No outfit matches." : "No outfits yet. Use “Save as…” to keep what you wear.") : "No My Outfits folder yet: “Save as…” makes one."}</li>`;
      return;
    }
    this.list.innerHTML = outfits
      .map((f) => {
        const worn = cur?.id === f.id;
        return `<li class="outfit${worn ? " worn" : ""}" data-outfit="${f.id}" title="Open: see what it has, wear it"><div class="outfit-name">${esc(f.name)}${worn ? ` <span class="badge-worn">worn</span>` : ""}</div><span class="outfit-open muted">›</span></li>`;
      })
      .join("");
  }

  /** One outfit: what it has, by kind, worn items marked. */
  renderOutfit(f, cur) {
    const worn = cur?.id === f.id;
    this.title.innerHTML = `${esc(f.name)}${worn ? ` <span class="badge-worn">worn</span>` : ""}`;
    const items = this.contents.get(f.id);
    if (!items) {
      this.list.innerHTML = `<li class="muted small">Loading…</li>`;
      return;
    }
    if (!items.length) {
      this.list.innerHTML = `<li class="muted small">This outfit has nothing to wear.</li>`;
      return;
    }
    const groups = [
      ["Body parts", (it) => it.type === ASSET.BODYPART],
      ["Clothing", (it) => it.type === ASSET.CLOTHING],
      ["Attachments", (it) => it.type === ASSET.OBJECT],
      ["Gestures", (it) => it.type === ASSET.GESTURE],
    ];
    const rows = [];
    for (const [head, is] of groups) {
      const list = items.filter(is).sort((a, b) => kindLabel(a).localeCompare(kindLabel(b)) || a.name.localeCompare(b.name));
      if (!list.length) continue;
      rows.push(`<li class="wearing-head">${head}</li>`);
      for (const it of list) {
        const on = this.inv.isWorn(it);
        rows.push(`<li class="wearing-item outfit-item${on ? " worn" : ""}"><span>${esc(it.name)} <span class="muted small">${esc(kindLabel(it))}</span></span>${on ? `<span class="small worn-mark" title="You wear this now">worn</span>` : ""}</li>`);
      }
    }
    const n = items.filter((it) => this.inv.isWorn(it)).length;
    rows.push(`<li class="muted small outfit-count">${items.length} item${items.length === 1 ? "" : "s"}, ${n} worn now</li>`);
    this.list.innerHTML = rows.join("");
  }

  renderWearing() {
    const groups = [
      ["Body parts", []],
      ["Clothing", []],
      ["Attachments", []],
      ["Gestures", []],
    ];
    for (const it of this.inv.wornItems()) {
      const g = it.type === ASSET.BODYPART ? 0 : it.type === ASSET.CLOTHING ? 1 : it.type === ASSET.OBJECT ? 2 : 3;
      groups[g][1].push(it);
    }
    const rows = [];
    for (const [title, items] of groups) {
      if (!items.length) continue;
      items.sort((a, b) => kindLabel(a).localeCompare(kindLabel(b)) || a.name.localeCompare(b.name));
      rows.push(`<li class="wearing-head">${title}</li>`);
      for (const it of items) {
        const extra = it.type === ASSET.OBJECT ? this.pointName(it.id) : kindLabel(it);
        const btn = it.type === ASSET.BODYPART ? "" : `<button data-off="${it.id}">${it.type === ASSET.OBJECT ? "Detach" : it.type === ASSET.GESTURE ? "Deactivate" : "Take off"}</button>`;
        rows.push(`<li class="wearing-item"><span>${esc(it.name)} <span class="muted small">${esc(extra)}</span></span>${btn}</li>`);
      }
    }
    this.wearing.innerHTML = rows.join("") || `<li class="muted small">Nothing worn (the Current Outfit folder is still loading).</li>`;
  }
}

function kindLabel(it) {
  if (it.type === ASSET.CLOTHING || it.type === ASSET.BODYPART) return WEARABLE_NAMES[it.flags & 0xff] || "";
  if (it.type === ASSET.OBJECT) return "Object";
  if (it.type === ASSET.GESTURE) return "Gesture";
  return "";
}
