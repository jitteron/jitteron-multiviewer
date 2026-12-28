// Search window: People, Groups, Places, Land sales, Events and Classifieds,
// with paging, a details pane and actions (teleport, IM, offer teleport).
// Nearby objects and Nearby profiles search what is round the account
// (session/near-search.js) and show the text that matched under each result.
// People get a full profile: picture, groups, interests, picks, classifieds,
// first life and your private notes.
import { Floater } from "./floater.js";
import { PAGE_SIZE, PLACE_CATEGORIES, EVENT_CATEGORIES, CLASSIFIED_CATEGORIES, LAND_TYPE, PROFILE_FLAG, ageOf } from "../session/directory.js";
import { NULL_UUID } from "../net/uuid.js";
import { textureBox } from "./texture-image.js";
import { findSlurls, makeSlurl } from "../net/slurl.js";
import { watchWorn, detectGear } from "../session/worn.js";
import { guessLanguage } from "../session/language.js";
import { joinGroup } from "./groups-ui.js";
import { NearSearch } from "../session/near-search.js";

/** The profile's tabs: [id, label, the profile parts it shows]. */
const PROFILE_TABS = [
  ["about", "About", ["properties", "groups"]],
  ["worn", "Wearing", ["worn"]],
  ["interests", "Interests", ["interests"]],
  ["picks", "Picks", ["picks"]],
  ["classifieds", "Classifieds", ["classifieds"]],
  ["firstlife", "1st Life", ["properties"]],
  ["notes", "Notes", ["notes"]],
];

const TABS = [
  ["people", "People"],
  ["groups", "Groups"],
  ["places", "Places"],
  ["land", "Land"],
  ["events", "Events"],
  ["classifieds", "Classifieds"],
  ["nearobjects", "Nearby objects"],
  ["nearpeople", "Nearby profiles"],
];
/** The tabs that search round the account instead of the grid's directory. */
const NEAR = new Set(["nearobjects", "nearpeople"]);

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export class SearchUI {
  constructor({ agent, world, chat, toast }) {
    this.agent = agent;
    this.dir = agent.directory;
    this.near = new NearSearch(agent);
    this.world = world; // for pictures (world.assets); optional
    this.chat = chat;
    this.toast = toast;
    this.tab = "people";
    this.start = 0;
    this.history = []; // results the details pane came from (its Back button)
    this.current = null;
    this.f = new Floater("search", "Search", { width: 720, height: 600 });
    this.f.body.innerHTML = `
      <div class="tabs search-tabs"></div>
      <form class="search-form">
        <div class="row">
          <input type="search" class="q" placeholder="Search…" />
          <button type="submit" class="primary">Search</button>
        </div>
        <div class="row small search-opts"></div>
        <div class="row small maturity">
          <label class="check"><input type="checkbox" class="pg" checked /> General</label>
          <label class="check"><input type="checkbox" class="mature" checked /> Moderate</label>
          <label class="check"><input type="checkbox" class="adult" /> Adult</label>
        </div>
      </form>
      <div class="search-split">
        <ul class="list search-results"></ul>
        <div class="search-detail muted small">Select a result for details.</div>
      </div>
      <div class="row small pager"><button class="prev">◀ Previous</button><span class="count muted"></span><button class="next">Next ▶</button></div>`;
    const $ = (s) => this.f.body.querySelector(s);
    this.$ = $;
    for (const [id, label] of TABS) {
      const b = document.createElement("button");
      b.className = "tab" + (id === this.tab ? " active" : "");
      b.dataset.tab = id;
      b.textContent = label;
      b.type = "button";
      b.onclick = () => this.select(id);
      $(".search-tabs").append(b);
    }
    $(".search-form").onsubmit = (e) => {
      e.preventDefault();
      this.start = 0;
      this.search();
    };
    $(".prev").onclick = () => {
      this.start = Math.max(0, this.start - PAGE_SIZE);
      this.search();
    };
    $(".next").onclick = () => {
      this.start += PAGE_SIZE;
      this.search();
    };
    this.rowSync = []; // the group rows' Join buttons, kept in step with the account's groups
    agent.on("groups", () => this.rowSync.forEach((f) => f()));
    this.select("people");
  }

  toggle() {
    this.f.toggle();
    if (this.f.open) this.$(".q").focus();
  }

  select(tab) {
    this.tab = tab;
    this.cancelProfile?.();
    this.current = null;
    this.history = [];
    for (const b of this.$(".search-tabs").children) b.classList.toggle("active", b.dataset.tab === tab);
    const opts = this.$(".search-opts");
    const sel = (cls, list) => `<select class="${cls}">${list.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select>`;
    opts.innerHTML =
      tab === "places" ? sel("cat", PLACE_CATEGORIES)
      : tab === "events" ? `${sel("mode", [["u", "In progress and upcoming"], ["0", "Today"], ["1", "Tomorrow"], ["2", "In 2 days"], ["-1", "Yesterday"]])}${sel("cat", EVENT_CATEGORIES)}`
      : tab === "classifieds" ? sel("cat", CLASSIFIED_CATEGORIES)
      : tab === "land" ? `${sel("ltype", [[LAND_TYPE.ALL, "All types"], [LAND_TYPE.MAINLAND, "Mainland"], [LAND_TYPE.ESTATE, "Estates"], [LAND_TYPE.AUCTION, "Auctions"]])}
          <input class="maxprice sz-num" type="number" min="0" placeholder="Max L$" />
          <input class="minarea sz-num" type="number" min="0" placeholder="Min m²" />
          ${sel("sort", [["price", "Price"], ["sqm", "L$/m²"], ["area", "Area"], ["name", "Name"]])}`
      : "";
    this.cancel?.();
    this.cancel = null;
    this.start = 0;
    this.$(".maturity").hidden = tab === "people" || NEAR.has(tab);
    this.$(".q").hidden = tab === "land";
    this.$(".q").placeholder = { people: "Name", groups: "Group name", places: "Place, keyword", events: "Event", classifieds: "Keyword", nearobjects: "Name, description, floating text or owner (empty: everything)", nearpeople: "Text in their profiles (empty: everyone nearby)" }[tab] || "";
    this.$(".search-results").innerHTML = "";
    this.$(".search-detail").textContent = "Select a result for details.";
    this.$(".count").textContent = "";
  }

  maturity() {
    return { pg: this.$(".pg").checked, mature: this.$(".mature").checked, adult: this.$(".adult").checked };
  }

  search() {
    const text = this.$(".q").value.trim();
    const v = (cls) => this.$(`.search-opts .${cls}`)?.value;
    const list = this.$(".search-results");
    if (this.tab !== "land" && this.tab !== "events" && text.length < 3 && this.tab !== "classifieds" && !NEAR.has(this.tab)) {
      list.innerHTML = `<li class="empty">Type at least 3 characters.</li>`;
      return;
    }
    this.cancel?.();
    list.innerHTML = `<li class="empty">Searching…</li>`;
    const onUpdate = (rows, done) => this.renderResults(rows, done);
    // what is nearby comes whole: its pages are cut here, and the list is redrawn as details arrive
    const onNear = (rows, done, progress) => this.renderResults(rows.slice(this.start), done, { ...progress, found: rows.length });
    if (this.tab === "nearpeople" && this.agent.rlv?.hideNearby?.()) {
      list.innerHTML = `<li class="empty">The people nearby are hidden at the moment (RLV).</li>`;
      return;
    }
    const m = this.maturity();
    switch (this.tab) {
      case "people": this.cancel = this.dir.people(text, this.start, onUpdate); break;
      case "groups": this.cancel = this.dir.groups(text, this.start, m, onUpdate); break;
      case "places": this.cancel = this.dir.places(text, this.start, { ...m, category: Number(v("cat")) }, onUpdate); break;
      case "events": this.cancel = this.dir.events(text, this.start, { ...m, mode: v("mode"), category: Number(v("cat")) }, onUpdate); break;
      case "classifieds": this.cancel = this.dir.classifieds(text, this.start, { ...m, category: Number(v("cat")) }, onUpdate); break;
      case "nearobjects": this.cancel = this.near.objects(text, onNear); break;
      case "nearpeople": this.cancel = this.near.people(text, onNear); break;
      case "land": this.cancel = this.dir.land(this.start, { ...m, type: Number(v("ltype")), maxPrice: Number(v("maxprice")) || 0, minArea: Number(v("minarea")) || 0, sort: v("sort") }, onUpdate); break;
    }
  }

  renderResults(rows, done, near = null) {
    const list = this.$(".search-results");
    const scroll = list.scrollTop; // nearby results are redrawn as they come: the list stays where it was
    list.innerHTML = "";
    this.rowSync = [];
    if (!rows.length) {
      const people = this.tab === "nearpeople";
      const none = near && (done ? (near.total ? "Nothing nearby matches." : `No ${people ? "people" : "objects"} nearby.`) : `Reading ${people ? "profiles" : "objects"}… ${near.known} of ${near.total}`);
      list.innerHTML = `<li class="empty">${none || (done ? "No results." : "Searching…")}</li>`;
    }
    for (const r of rows.slice(0, PAGE_SIZE)) {
      const li = document.createElement("li");
      li.tabIndex = 0;
      li.innerHTML = `<span class="name"></span><span class="dist"></span>`;
      li.querySelector(".name").textContent = r.name;
      li.querySelector(".dist").textContent = info(r);
      if (r.kind === "person" && r.online) li.prepend(Object.assign(document.createElement("span"), { className: "dot on" }));
      if (near) {
        if (r.snip) li.append(snippet(r.snip));
        if (!this.history.length && this.current?.id === r.id) li.classList.add("sel");
      }
      li.onclick = () => {
        for (const x of list.children) x.classList.remove("sel");
        li.classList.add("sel");
        this.history = [];
        this.details(r);
      };
      li.ondblclick = () => this.primary(r);
      if (r.kind === "group") li.append(...this.joinControls(r));
      list.append(li);
    }
    list.scrollTop = scroll;
    this.$(".count").textContent = rows.length ? `${this.start + 1}–${this.start + Math.min(rows.length, PAGE_SIZE)}${near ? ` of ${near.found}` : ""}${done ? "" : near ? ` · read ${near.known} of ${near.total}…` : "…"}` : "";
    this.$(".prev").disabled = this.start === 0;
    this.$(".next").disabled = near ? rows.length <= PAGE_SIZE : rows.length < PAGE_SIZE;
  }

  /** A group result's Join button, and "Member" in its place once the account is in the group. */
  joinControls(r) {
    const groups = this.agent.groupMgr;
    const member = Object.assign(document.createElement("span"), { className: "chip", textContent: "Member" });
    const join = Object.assign(document.createElement("button"), { type: "button", textContent: "Join", title: "Join this group" });
    const sync = () => {
      const is = !!groups?.isMember(r.id);
      member.hidden = !is;
      join.hidden = is;
    };
    join.onclick = async (e) => {
      e.stopPropagation(); // not a click on the row
      join.disabled = true;
      await joinGroup(groups, r.id, r.name, this.toast);
      join.disabled = false;
      sync();
    };
    join.ondblclick = (e) => e.stopPropagation();
    sync();
    this.rowSync.push(sync);
    return [member, join];
  }

  /** Double-click: the obvious thing for that kind of result. */
  primary(r) {
    if (r.kind === "person") this.chat.openIM(r.id, r.name);
    else if (r.kind !== "group" && r.kind !== "object") this.teleport(r);
  }

  async teleport(r) {
    try {
      const d = r.kind === "event" ? await this.dir.event(r.id) : r.kind === "classified" ? await this.dir.classified(r.id) : await this.dir.parcel(r.id);
      if (!d.sim || !d.global) throw new Error("No location for this result");
      this.dir.teleportGlobal(d.sim, d.global);
    } catch (e) {
      this.toast("Teleport", e.message);
    }
  }

  /** Show `r` in the details pane, with a way back to what is there now. */
  open(r) {
    if (this.current) this.history.push(this.current);
    this.details(r);
  }

  back() {
    const prev = this.history.pop();
    if (prev) this.details(prev);
  }

  /** A "◀ Back" button when the pane was reached from another result. */
  backButton() {
    if (!this.history.length) return null;
    const b = document.createElement("button");
    b.className = "back small";
    b.textContent = `◀ ${this.history[this.history.length - 1].name}`;
    b.onclick = () => this.back();
    return b;
  }

  async details(r) {
    this.cancelProfile?.();
    this.cancelProfile = null;
    this.current = r;
    const box = this.$(".search-detail");
    box.classList.remove("muted");
    if (r.kind === "person") return this.profile(r, box);
    box.innerHTML = `<h3></h3><p class="muted">Loading…</p>`;
    box.querySelector("h3").textContent = r.name;
    const actions = [];
    let body = "";
    try {
      switch (r.kind) {
        case "group": {
          const g = await this.dir.group(r.id);
          body = `<p><b>Members:</b> ${g.members} · <b>Join:</b> ${g.open ? (g.fee ? `L$${g.fee}` : "free") : "invitation only"}</p><p><b>Founder:</b> ${esc(this.agent.nameOf(g.founder))}</p><p class="about">${esc(g.charter)}</p>`;
          if (this.openGroup) actions.push(["Group details", () => this.openGroup(r.id, r.name)]);
          if (g.founder && g.founder !== NULL_UUID) actions.push(["Founder's profile", () => this.open({ kind: "person", id: g.founder, name: this.agent.nameOf(g.founder) })]);
          break;
        }
        case "object": {
          const at = r.pos.map(Math.round);
          const line = (label, text) => (text ? `<p><b>${label}:</b> ${esc(text)}</p>` : "");
          body = `${line("Owner", r.ownerName)}<p><b>Where:</b> ${esc(r.region.name || "this region")} (${at.join(", ")}) · ${Math.round(r.distance)} m away</p>${r.saleType ? `<p><b>For sale:</b> L$${r.salePrice}</p>` : ""}${line("Floating text", r.text)}<p class="about">${esc(r.description)}</p>`;
          if (r.ownerName) actions.push(["Owner's profile", () => this.open({ kind: "person", id: r.owner, name: r.ownerName })]);
          // a spot beside it, not inside it; only within the region the account is in (pos is in its coordinates)
          if (r.region === this.agent.region) actions.push(["Go there", () => this.teleportPlace({ region: r.region.name, x: Math.max(1, Math.min(255, r.pos[0] + 1.5)), y: Math.max(1, Math.min(255, r.pos[1])), z: r.pos[2] + 1 })]);
          actions.push(["Copy key", () => navigator.clipboard?.writeText(r.id).then(() => this.toast("Object", `Copied the key of ${r.name}`), () => {})]);
          break;
        }
        case "event": {
          const e = await this.dir.event(r.id);
          body = `<p><b>When:</b> ${esc(e.date)} (${e.duration} min)</p><p><b>Where:</b> ${esc(e.sim)}</p><p><b>Category:</b> ${esc(e.category)} · <b>Host:</b> ${esc(e.creator)}${e.cover ? ` · <b>Cover:</b> L$${e.amount ?? e.cover}` : ""}</p><p class="about">${esc(e.desc)}</p>`;
          actions.push(["Teleport", () => this.dir.teleportGlobal(e.sim, e.global)]);
          break;
        }
        case "classified": {
          const c = await this.dir.classified(r.id);
          body = `<p><b>Where:</b> ${esc(c.parcel)}, ${esc(c.sim)}</p><p class="about">${esc(c.desc)}</p>`;
          actions.push(["Teleport", () => this.dir.teleportGlobal(c.sim, c.global)]);
          break;
        }
        default: {
          const p = await this.dir.parcel(r.id);
          const local = p.global.map((v, i) => (i < 2 ? Math.round(v % 256) : Math.round(v)));
          body = `<p><b>Region:</b> ${esc(p.sim)} (${local.join(", ")})</p><p><b>Area:</b> ${p.area} m²${p.salePrice ? ` · <b>For sale:</b> L$${p.salePrice}` : ""} · <b>Traffic:</b> ${Math.round(p.dwell)}</p><p class="about">${esc(p.desc)}</p>`;
          actions.push(["Teleport", () => this.dir.teleportGlobal(p.sim, p.global)]);
        }
      }
    } catch (e) {
      body = `<p class="muted">${esc(e.message)}</p>`;
    }
    if (this.current !== r) return; // another result was chosen meanwhile
    box.innerHTML = `<h3></h3>${body}<div class="row actions"></div>`;
    box.querySelector("h3").textContent = r.name;
    const back = this.backButton();
    if (back) box.prepend(back);
    for (const [label, fn] of actions) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = fn;
      box.querySelector(".actions").append(b);
    }
  }

  // ---- full profile ------------------------------------------------------------------
  /** A person's whole profile in the details pane, filled in as its parts arrive. */
  profile(r, box) {
    const self = r.id === this.agent.agentId;
    const assets = this.world?.assets;
    box.innerHTML = `
      <div class="profile">
        <div class="pf-head">
          <div class="pf-pic"></div>
          <div class="pf-info"><h3></h3><div class="pf-meta small"></div><div class="row actions"></div></div>
        </div>
        <div class="tabs pf-tabs"></div>
        <div class="pf-body"></div>
      </div>`;
    const q = (s) => box.querySelector(s);
    q("h3").textContent = r.name;
    const back = this.backButton();
    if (back) box.prepend(back);

    const actions = [["Send IM", () => this.chat.openIM(r.id, r.name)]];
    if (!self) actions.push(["Offer teleport", () => this.agent.offerTeleport(r.id)]);
    if (!self && this.chat.pay) actions.push(["Pay…", () => this.chat.pay(r.id, r.name)]);
    actions.push(["Copy key", () => navigator.clipboard?.writeText(r.id).then(() => this.toast("Profile", `Copied ${r.name}'s key`), () => {})]);
    for (const [label, fn] of actions) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = fn;
      q(".actions").append(b);
    }

    const tabs = PROFILE_TABS.filter(([id]) => !(self && id === "notes"));
    let tab = "about";
    let data = { id: r.id };
    let shownImage;
    const shown = new Map(); // tab -> the parts it was last drawn from
    const tabButtons = new Map();
    for (const [id] of tabs) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tab";
      b.onclick = () => {
        tab = id;
        shown.delete(id);
        render();
      };
      tabButtons.set(id, b);
      q(".pf-tabs").append(b);
    }

    const render = () => {
      const p = data.properties;
      // picture, once its id is known
      const img = p?.image || (data.done ? NULL_UUID : undefined);
      if (img !== undefined && img !== shownImage) {
        shownImage = img;
        q(".pf-pic").replaceWith(textureBox(assets, img, { className: "pf-pic", empty: "No picture" }));
      }
      q(".pf-meta").replaceChildren(...this.profileMeta(r, p, data.done, data));
      for (const [id, label, parts] of tabs) {
        const list = parts.length === 1 && Array.isArray(data[parts[0]]) ? data[parts[0]] : null;
        tabButtons.get(id).textContent = list?.length ? `${label} (${list.length})` : label;
        tabButtons.get(id).classList.toggle("active", id === tab);
      }
      // redraw the open tab only when its parts changed (keeps the notes being typed)
      const parts = tabs.find(([id]) => id === tab)[2];
      const key = parts.map((k) => data[k]);
      if (key.includes(undefined)) key.push(data.done); // the end of the wait matters only to a part still missing
      const last = shown.get(tab);
      if (last && last.length === key.length && last.every((v, i) => v === key[i])) return;
      shown.set(tab, key);
      q(".pf-body").replaceChildren(...this.profileTab(tab, r, data, assets));
    };

    render();
    const cancelParts = this.dir.profile(r.id, (p) => {
      if (this.current !== r) return;
      data = { ...p, worn: data.worn };
      render();
    });
    const stopWorn = watchWorn(this.agent, r.id, (worn) => {
      data = { ...data, worn };
      render();
    }, { keep: this.keepSelected });
    this.cancelProfile = () => {
      cancelParts();
      stopWorn();
    };
  }

  /** The lines under the name: born and age, partner, account, link, languages, known systems worn. */
  profileMeta(r, p, done, data = {}) {
    const out = [];
    const line = (label, ...content) => {
      const d = document.createElement("div");
      if (label) d.append(Object.assign(document.createElement("b"), { textContent: `${label}: ` }));
      d.append(...content);
      out.push(d);
    };
    const gear = detectGear(data.worn || []);
    const gearLine = () => {
      if (!gear.length) return;
      line("Detected", ...gear.map((g) => Object.assign(document.createElement("span"), { className: "chip pf-gear", textContent: g.label, title: `${g.about}\nSeen in: ${g.items.join(", ")}` })));
    };
    if (!p) {
      line("", done ? "No profile answer from the simulator." : "Loading…");
      gearLine();
      return out;
    }
    const online = r.online || p.flags & PROFILE_FLAG.ONLINE;
    if (online) line("", Object.assign(document.createElement("span"), { className: "dot on" }), " Online");
    if (p.born) {
      const age = ageOf(p.born);
      line("Born", `${p.born}${age ? ` (${age})` : ""}`);
    }
    if (p.partner && p.partner !== NULL_UUID) {
      const a = document.createElement("a");
      a.href = "#";
      a.textContent = this.agent.nameOf(p.partner);
      a.onclick = (e) => {
        e.preventDefault();
        this.open({ kind: "person", id: p.partner, name: this.agent.nameOf(p.partner) });
      };
      line("Partner", a);
    }
    const account = [
      p.charter && p.charter !== "Resident" ? p.charter : "",
      p.flags & PROFILE_FLAG.TRANSACTED ? "Payment info used" : p.flags & PROFILE_FLAG.IDENTIFIED ? "Payment info on file" : "",
      p.flags & PROFILE_FLAG.AGE_VERIFIED ? "Age verified" : "",
    ].filter(Boolean);
    if (account.length) line("Account", account.join(" · "));
    if (p.url) line("Web", link(p.url));
    const stated = data.interests?.languages?.trim();
    const guess = stated ? "" : guessLanguage(`${p.about || ""}\n${p.flAbout || ""}`);
    if (stated) line("Language", stated);
    else if (data.interests || done) line("Language", guess ? `${guess} (guessed from the profile text)` : "not stated");
    gearLine();
    return out;
  }

  /** The content of one profile tab. */
  profileTab(tab, r, data, assets) {
    const el = (tag, props = {}, ...kids) => {
      const e = Object.assign(document.createElement(tag), props);
      e.append(...kids);
      return e;
    };
    const waiting = (what) => el("p", { className: "muted", textContent: data.done ? `No ${what} came from the simulator.` : "Loading…" });
    const text = (t, none) => el("p", { className: t ? "about" : "about muted" }, t || none);
    switch (tab) {
      case "about": {
        const p = data.properties;
        if (!p) return [waiting("profile")];
        const out = [this.richText(p.about, "No profile text.")];
        out.push(el("h4", { textContent: "Groups" }));
        if (!data.groups) out.push(waiting("group list"));
        else if (!data.groups.length) out.push(el("p", { className: "muted", textContent: "No groups shown." }));
        else {
          const ul = el("ul", { className: "list pf-list" });
          for (const g of [...data.groups].sort((a, b) => a.name.localeCompare(b.name))) {
            const li = el("li", { tabIndex: 0 }, el("span", { className: "name", textContent: g.name }), el("span", { className: "dist", textContent: g.title }));
            li.onclick = () => this.open({ kind: "group", id: g.id, name: g.name });
            ul.append(li);
          }
          out.push(ul);
        }
        return out;
      }
      case "worn": {
        const worn = data.worn;
        if (!worn) return [el("p", { className: "muted", textContent: "Not in sight: what someone wears shows only while they are near this account." })];
        const out = [];
        if (r.id !== this.agent.agentId) out.push(el("p", { className: "muted small", textContent: "Second Life doesn't show other people's HUDs. RLV, Mama Allpa and other systems are recognised by the names and floating text of what is worn, so one that is only a HUD won't show." }));
        for (const g of detectGear(worn)) out.push(el("p", { className: "small" }, el("b", { textContent: `${g.label}: ` }), `${g.about} (${g.items.join(", ")})`));
        if (!worn.length) return [...out, el("p", { className: "muted", textContent: "No attachments." })];
        const ul = el("ul", { className: "list pf-list pf-worn" });
        for (const it of worn) {
          const title = [it.name, it.description, it.text && `Floating text: ${it.text}`, `${it.prims} prim${it.prims === 1 ? "" : "s"}`].filter(Boolean).join("\n");
          ul.append(el("li", { title }, el("span", { className: "name", textContent: it.name || (it.name === undefined ? "(name not received)" : "(no name)") }), el("span", { className: "dist", textContent: it.pointName })));
        }
        return [...out, ul];
      }
      case "interests": {
        const i = data.interests;
        if (!i) return [waiting("interests")];
        const row = (label, items, extra) => el("p", {}, el("b", { textContent: `${label}: ` }), [...items, extra].filter(Boolean).join(", ") || "—");
        return [row("I want to", i.wantTo, i.wantToText), row("Skills", i.skills, i.skillsText), row("Languages", [], i.languages)];
      }
      case "picks":
      case "classifieds": {
        const list = data[tab];
        if (!list) return [waiting(tab)];
        if (!list.length) return [el("p", { className: "muted", textContent: tab === "picks" ? "No picks." : "No classifieds." })];
        const ul = el("ul", { className: "list pf-list" });
        for (const item of list) {
          const li = el("li", { tabIndex: 0 }, el("span", { className: "name", textContent: item.name }));
          const more = el("div", { className: "pf-item", hidden: true });
          li.onclick = () => {
            more.hidden = !more.hidden;
            if (!more.hidden && !more.childElementCount) this.profileItem(tab, r, item, more, assets);
          };
          ul.append(li, more);
        }
        return [ul];
      }
      case "firstlife": {
        const p = data.properties;
        if (!p) return [waiting("profile")];
        return [textureBox(assets, p.flImage, { className: "pf-flpic", empty: "No picture" }), this.richText(p.flAbout, "No first life text.")];
      }
      case "notes": {
        if (data.notes === undefined && !data.done) return [waiting("notes")];
        const area = el("textarea", { className: "pf-notes", value: data.notes || "", placeholder: "Private notes about this person (only you see them)" });
        const status = el("span", { className: "muted small" });
        let timer = null, saved = area.value;
        const save = () => {
          clearTimeout(timer);
          timer = null;
          if (area.value === saved) return;
          saved = area.value;
          this.dir.saveNotes(r.id, saved);
          status.textContent = "Saved";
        };
        area.oninput = () => {
          status.textContent = "";
          clearTimeout(timer);
          timer = setTimeout(save, 1000);
        };
        area.onblur = save;
        return [area, status];
      }
    }
    return [];
  }

  /** A pick's or classified's details, opened under its line in the list. */
  async profileItem(kind, r, item, box, assets) {
    box.textContent = "Loading…";
    try {
      const d = kind === "picks" ? await this.dir.pick(r.id, item.id) : await this.dir.classified(item.id);
      const where = [d.parcel, d.sim].filter(Boolean).join(", ");
      box.replaceChildren();
      if (where) box.append(Object.assign(document.createElement("p"), { className: "small", innerHTML: `<b>Where:</b> ${esc(where)}${kind === "classifieds" && d.price ? ` · <b>Listing:</b> L$${d.price}` : ""}` }));
      // where it is: the pick's own location, else the first SLURL in its description
      const g = (d.global || []).map(Number);
      const place = d.sim && g.length >= 2 && (g[0] || g[1])
        ? { region: d.sim, x: g[0] % 256, y: g[1] % 256, z: g[2] || 30 }
        : findSlurls(d.desc)[0]?.place;
      if (place) {
        const url = makeSlurl(place.region, place.x, place.y, place.z);
        const p = document.createElement("p");
        p.className = "small pf-slurl";
        p.append(Object.assign(document.createElement("b"), { textContent: "SLURL: " }), this.slurlLink(url, place));
        box.append(p);
        const row = Object.assign(document.createElement("div"), { className: "row actions" });
        const tp = Object.assign(document.createElement("button"), { className: "primary", textContent: "Teleport", title: `Teleport to ${place.region} (${[place.x, place.y, place.z].map(Math.round).join(", ")})` });
        tp.onclick = () => this.teleportPlace(place);
        const copy = Object.assign(document.createElement("button"), { textContent: "Copy SLURL" });
        copy.onclick = () => navigator.clipboard?.writeText(makeSlurl(place.region, place.x, place.y, place.z)).then(() => this.toast("SLURL", "Copied"), () => {});
        row.append(tp, copy);
        box.append(row);
      }
      box.append(textureBox(assets, d.snapshot, { className: "pf-snap", empty: "No snapshot" }), this.richText(d.desc));
    } catch (e) {
      box.textContent = e.message;
    }
  }

  /** Teleport this account to an SLURL's place. */
  teleportPlace(place) {
    const { region, x, y, z } = place;
    this.toast("Teleport", `Teleporting to ${region} (${[x, y, z].map(Math.round).join(", ")})…`);
    this.agent.teleportTo(region, x, y, z).catch((e) => this.toast("Teleport", e.message));
  }

  /** An SLURL as a link that teleports (instead of opening the map website). */
  slurlLink(text, place) {
    const a = Object.assign(document.createElement("a"), { href: "#", className: "slurl", textContent: text, title: `Teleport to ${place.region}` });
    a.onclick = (e) => {
      e.preventDefault();
      this.teleportPlace(place);
    };
    return a;
  }

  /** Profile or pick text, with its SLURLs as teleport links and other web addresses as browser links. */
  richText(text, none = "") {
    const p = document.createElement("p");
    p.className = text ? "about" : "about muted";
    const s = String(text || "");
    if (!s) {
      p.textContent = none;
      return p;
    }
    let at = 0;
    for (const m of findSlurls(s)) {
      p.append(...webLinks(s.slice(at, m.start)), this.slurlLink(m.text, m.place));
      at = m.end;
    }
    p.append(...webLinks(s.slice(at)));
    return p;
  }
}

/** Plain text split into strings and browser links for the http(s) addresses in it. */
function webLinks(text) {
  const out = [];
  const re = /\bhttps?:\/\/[^\s<>"']+/gi;
  let at = 0, m;
  while ((m = re.exec(text))) {
    // leave sentence punctuation (and an unmatched closing bracket) outside the link
    let url = m[0].replace(/[.,;:!?'"]+$/, "");
    if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
    out.push(text.slice(at, m.index), link(url));
    at = m.index + url.length;
    re.lastIndex = at;
  }
  out.push(text.slice(at));
  return out.filter((x) => x !== "");
}

/** A link that opens in the browser, for http(s) addresses only. */
function link(url) {
  if (!/^https?:\/\//i.test(url)) return document.createTextNode(url);
  return Object.assign(document.createElement("a"), { href: url, target: "_blank", rel: "noopener noreferrer", textContent: url });
}

/** The text that matched, under a nearby result: where it was found and the words round it. */
function snippet(s) {
  const el = document.createElement("span");
  el.className = "snip";
  if (s.label) el.append(Object.assign(document.createElement("b"), { textContent: `${s.label}: ` }));
  el.append(s.before || "");
  if (s.match) el.append(Object.assign(document.createElement("mark"), { textContent: s.match }));
  el.append(s.after || "");
  return el;
}

function info(r) {
  switch (r.kind) {
    case "object": return `${Math.round(r.distance)} m`;
    case "person": return r.distance !== undefined ? `${Math.round(r.distance)} m` : r.online ? "online" : "";
    case "group": return `${r.members} members`;
    case "event": return r.date;
    case "place": return `traffic ${Math.round(r.traffic)}`;
    case "classified": return r.price ? `L$${r.price}` : "";
    case "land": return `L$${r.price} · ${r.area} m²`;
    default: return "";
  }
}
