// Inspect (right-click an object → Inspect), as in Firestorm: every prim of
// the object with its name, description, owner, creator and creation date,
// and what it costs to draw (faces, vertices, triangles, textures), with the
// totals and the land impact. Selecting the prims is how the simulator is
// asked for their properties; they are let go when the window closes.
import { Floater } from "./floater.js";
import { NULL_UUID } from "../net/uuid.js";

const COLUMNS = [
  ["name", "Name"], ["desc", "Description"], ["owner", "Owner"], ["creator", "Creator"], ["created", "Created"],
  ["faces", "Faces", true], ["verts", "Vertices", true], ["tris", "Triangles", true], ["textures", "Textures", true],
];

/** What a drawn prim costs: faces, vertices, triangles and its texture ids. */
export function primStats(e) {
  let verts = 0, tris = 0;
  const visit = (m) => {
    const g = m?.geometry;
    if (g?.attributes?.position) {
      verts += g.attributes.position.count;
      tris += Math.floor((g.index ? g.index.count : g.attributes.position.count) / 3);
    }
    for (const c of m?.children || []) visit(c);
  };
  visit(e.mesh);
  const n = Math.max(1, e.numFaces || e.obj.textureEntry?.faces?.length || 1);
  const textures = new Set();
  for (const f of (e.obj.textureEntry?.faces || []).slice(0, n)) if (f.textureId && f.textureId !== NULL_UUID) textures.add(f.textureId);
  return { faces: n, verts, tris, textures };
}

export class InspectUI {
  /**
   * showProfile(id, name): someone's profile. edit(entry): the prim in the
   * build window. keep(region, localId): true while the build window has it
   * selected (it stays selected when this window closes).
   */
  constructor({ agent, toast, showProfile, edit, keep }) {
    this.agent = agent;
    this.toast = toast;
    this.showProfile = showProfile;
    this.editEntry = edit;
    this.keep = keep;
    this.prims = [];
    this.sort = { key: null, dir: 1 };
    this.sel = null;
    this.f = new Floater("inspect", "Inspect", { width: 760, height: 420, top: 80 });
    this.f.body.classList.add("ins");
    this.f.body.innerHTML = `
      <div class="ins-sum small"></div>
      <div class="ins-wrap"><table class="ins-table"><thead><tr></tr></thead><tbody></tbody></table></div>
      <div class="row ins-actions">
        <button type="button" data-a="owner">Owner's profile</button>
        <button type="button" data-a="creator">Creator's profile</button>
        <button type="button" data-a="key">Copy key</button>
        <button type="button" data-a="edit">Edit</button>
        <span class="grow"></span>
        <button type="button" data-a="refresh">Refresh</button>
      </div>`;
    const head = this.f.body.querySelector("thead tr");
    for (const [key, label, numeric] of COLUMNS) {
      const th = Object.assign(document.createElement("th"), { textContent: label, className: numeric ? "num" : "", title: "Sort" });
      th.onclick = () => {
        this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : numeric ? -1 : 1 };
        this.render();
      };
      head.append(th);
    }
    for (const b of this.f.body.querySelectorAll("[data-a]")) b.onclick = () => this.action(b.dataset.a);
    this.f.el.querySelector(".close").addEventListener("click", () => this.release());
    agent.on("object-properties-full", (p) => {
      if (this.f.open && this.prims.some((x) => x.e.obj.fullId === p.id)) this.renderSoon();
    });
    agent.on("object-removed", (r, o) => {
      if (this.prims.some((x) => x.e.obj === o)) {
        this.prims = this.prims.filter((x) => x.e.obj !== o);
        this.renderSoon();
      }
    });
  }

  /** Inspect an object: `prims` are its entries (root first), `title` its name. */
  show(region, prims, title) {
    this.release();
    this.region = region;
    this.prims = prims.map((e) => ({ e, stats: primStats(e) }));
    this.sel = prims[0] || null;
    this.title = title;
    this.cost = null;
    this.f.el.querySelector(".floater-title h2").textContent = `Inspect: ${title || "object"}`;
    this.select();
    this.f.show();
    this.render();
    const root = prims[0];
    this.agent.builder.costs(region, [root.obj.fullId]).then((c) => {
      this.cost = c[root.obj.fullId] || null;
      this.render();
    }, () => {});
  }

  select() {
    const ids = this.prims.map((x) => x.e.obj.localId);
    if (ids.length) this.agent.builder.select(this.region, ids);
  }

  /** Let go of the prims (those the build window isn't editing). */
  release() {
    if (!this.region || !this.prims.length) return;
    const ids = this.prims.map((x) => x.e.obj.localId).filter((id) => !this.keep?.(this.region, id));
    if (ids.length) this.agent.builder.deselect(this.region, ids);
    this.prims = [];
  }

  row(x) {
    const p = this.agent.builder.properties.get(x.e.obj.fullId);
    const name = (id) => (id && id !== NULL_UUID ? this.agent.nameOf(id) : "…");
    return {
      name: p?.name ?? "…", desc: p?.description ?? "", owner: name(p?.owner || x.e.obj.ownerId), creator: name(p?.creator),
      created: p?.created ? new Date(p.created * 1000) : null,
      faces: x.stats.faces, verts: x.stats.verts, tris: x.stats.tris, textures: x.stats.textures.size,
    };
  }

  renderSoon() {
    clearTimeout(this.rt);
    this.rt = setTimeout(() => this.render(), 100);
  }

  render() {
    if (!this.f.open) return;
    const rows = this.prims.map((x) => ({ x, r: this.row(x) }));
    const { key, dir } = this.sort;
    if (key) rows.sort((a, b) => {
      const va = a.r[key], vb = b.r[key];
      if (va instanceof Date || vb instanceof Date) return dir * ((va?.getTime() || 0) - (vb?.getTime() || 0));
      return typeof va === "number" ? dir * (va - vb) : dir * String(va).localeCompare(String(vb));
    });
    const tbody = this.f.body.querySelector("tbody");
    tbody.replaceChildren(...rows.map(({ x, r }) => {
      const tr = document.createElement("tr");
      tr.classList.toggle("sel", x.e === this.sel);
      for (const [k, , numeric] of COLUMNS) {
        const td = document.createElement("td");
        const v = r[k];
        td.textContent = v instanceof Date ? v.toLocaleString() : v === null ? "" : String(v);
        if (numeric) td.className = "num";
        if (k === "desc") td.className = "wrap";
        tr.append(td);
      }
      tr.onclick = () => {
        this.sel = x.e;
        this.render();
      };
      tr.ondblclick = () => this.action("edit");
      return tr;
    }));
    const all = new Set();
    let faces = 0, verts = 0, tris = 0;
    for (const { stats } of this.prims) {
      faces += stats.faces;
      verts += stats.verts;
      tris += stats.tris;
      for (const t of stats.textures) all.add(t);
    }
    const n = this.prims.length;
    const parts = [
      `${n} prim${n === 1 ? "" : "s"}`, `${faces} faces`, `${verts.toLocaleString()} vertices`, `${tris.toLocaleString()} triangles`, `${all.size} texture${all.size === 1 ? "" : "s"}`,
    ];
    if (this.cost) parts.push(`Land impact ${Math.ceil(this.cost.landImpact)}`, `Physics ${this.cost.physics.toFixed(1)}`, `Download ${this.cost.streaming.toFixed(1)}`);
    this.f.body.querySelector(".ins-sum").replaceChildren(...parts.map((t) => Object.assign(document.createElement("span"), { textContent: t })));
    const p = this.sel && this.agent.builder.properties.get(this.sel.obj.fullId);
    for (const b of this.f.body.querySelectorAll("[data-a]")) {
      if (b.dataset.a === "owner") b.disabled = !p?.owner;
      if (b.dataset.a === "creator") b.disabled = !p?.creator;
      if (b.dataset.a === "key" || b.dataset.a === "edit") b.disabled = !this.sel;
    }
  }

  action(a) {
    const e = this.sel;
    const p = e && this.agent.builder.properties.get(e.obj.fullId);
    if (a === "refresh") {
      this.prims = this.prims.map((x) => ({ e: x.e, stats: primStats(x.e) }));
      this.select();
      return this.render();
    }
    if (!e) return;
    if (a === "owner" && p?.owner) this.showProfile?.(p.owner, this.agent.nameOf(p.owner));
    else if (a === "creator" && p?.creator) this.showProfile?.(p.creator, this.agent.nameOf(p.creator));
    else if (a === "key") navigator.clipboard?.writeText(e.obj.fullId).then(() => this.toast("Inspect", "Copied the key."), () => {});
    else if (a === "edit") this.editEntry?.(e);
  }
}
