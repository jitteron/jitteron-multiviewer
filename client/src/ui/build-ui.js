// Build window (Ctrl+B), laid out and driven like Firestorm's build floater.
// Tools: Focus (click to look at), Edit and Create (Ctrl+1 / 3 / 4). Edit
// modes: Move, Rotate, Stretch and Select face; holding Ctrl rotates and
// Ctrl+Shift stretches, as in the desktop viewer. World / Local ruler, grid
// snapping, Edit linked, Shift-drag to leave a copy behind, a drag over empty
// space to select what's in the rectangle, Shift-click to add or remove.
// Tabs: General (name, owner, permissions, sale, click action), Object
// (position, size, rotation, flags, shape), Features (flexible path, light),
// Texture and Content (the object's inventory). Edits go to the simulator and
// show locally until its update arrives.
import * as THREE from "three/webgpu";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { Floater, confirmBox } from "./floater.js";
import { chooseTexture } from "./profile-edit-ui.js";
import {
  PRIM_TYPES, primTypeOf, MATERIALS, PERM, PERM_FIELD, SALE_TYPES, CLICK_ACTIONS, OBJ_FLAG, decodeFlexible,
} from "../session/build.js";
import { PCODE_AVATAR, PCODE_PRIM, SCULPT_MESH, EP_FLEXIBLE, ownedBy } from "../world/objects.js";
import { NULL_UUID } from "../net/uuid.js";

const DEG = 180 / Math.PI;
const MODES = [["translate", "Move", "Move (drag the arrows; Shift-drag leaves a copy behind)"], ["rotate", "Rotate", "Rotate (hold Ctrl)"], ["scale", "Stretch", "Stretch (hold Ctrl+Shift)"], ["face", "Select face", "Click faces to texture them"]];
const TABS = [["general", "General"], ["object", "Object"], ["features", "Features"], ["texture", "Texture"], ["content", "Content"]];

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (v, d = 3) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const has = (mask, bit) => mask !== undefined && !!(mask & bit);

export class BuildUI {
  /** showProfile(id, name): someone's profile (the creator and owner links). */
  constructor({ agent, world, toast, showProfile }) {
    this.agent = agent;
    this.builder = agent.builder;
    this.world = world;
    this.toast = toast;
    this.showProfile = showProfile;
    this.selection = []; // entries; the last one is primary
    this.tool = "edit";
    this.mode = "translate"; // the chosen edit mode
    this.held = null; // the mode Ctrl / Ctrl+Shift switch to while held
    this.tab = "object";
    this.placing = "box";
    this.keepTool = false;
    this.face = -1; // -1 = all faces
    this.editLinked = false;
    this.snap = false;
    this.grid = 0.5;
    this.ruler = "world";
    this.clip = {}; // copied position / size / rotation
    this.costs = new Map(); // root object id -> { landImpact }
    this.contentsOf = null; // { key, items, error } for the Content tab
    this.f = new Floater("build", "Build", { width: 400, height: 640, left: innerWidth - 420, top: 56 });
    this.f.body.classList.add("bt");
    this.f.body.innerHTML = `
      <div class="seg bt-tools" role="tablist">
        <button type="button" data-tool="focus" title="Focus: click to look at something (Ctrl+1)">Focus</button>
        <button type="button" data-tool="edit" title="Edit: select and change objects (Ctrl+3)">Edit</button>
        <button type="button" data-tool="create" title="Create: click in the world to rez a prim (Ctrl+4)">Create</button>
      </div>
      <div class="bt-edit">
        <div class="seg bt-modes">${MODES.map(([v, l, t]) => `<button type="button" data-mode="${v}" title="${t}">${l}</button>`).join("")}</div>
        <div class="row small bt-opts">
          <label class="check" title="Select single prims of a link set"><input type="checkbox" class="linked" /> Edit linked</label>
          <label class="check" title="Snap moves to the grid, rotations to 15°"><input type="checkbox" class="snap" /> Snap</label>
          <label class="bt-grid" title="Grid size in metres">Grid <input type="number" class="grid sz-num" min="0.01" max="10" step="0.05" /></label>
          <label title="The axes the arrows follow">Ruler <select class="ruler"><option value="world">World</option><option value="local">Local</option></select></label>
        </div>
      </div>
      <div class="bt-create" hidden>
        <div class="shape-grid"></div>
        <label class="check small"><input type="checkbox" class="keep" /> Keep tool selected (rez several)</label>
      </div>
      <div class="bt-count small muted"></div>
      <div class="tabs build-tabs">${TABS.map(([id, l]) => `<button type="button" class="tab" data-tab="${id}">${l}</button>`).join("")}</div>
      <div class="build-body"></div>
      <div class="build-status small muted"></div>`;
    const q = (s) => this.f.body.querySelector(s);
    this.bodyEl = q(".build-body");
    this.statusEl = q(".build-status");
    this.countEl = q(".bt-count");
    for (const b of this.f.body.querySelectorAll("[data-tool]")) b.onclick = () => this.setTool(b.dataset.tool);
    for (const b of this.f.body.querySelectorAll("[data-mode]")) b.onclick = () => this.setMode(b.dataset.mode);
    for (const b of this.f.body.querySelectorAll("[data-tab]")) {
      b.onclick = () => {
        this.tab = b.dataset.tab;
        this.render();
      };
    }
    q(".linked").onchange = (e) => {
      this.editLinked = e.target.checked;
      const p = this.primary;
      if (p) this.selectEntry(this.editLinked ? p : this.world.rootOf(p), false);
    };
    q(".snap").onchange = (e) => {
      this.snap = e.target.checked;
      this.applyGizmoOptions();
    };
    q(".grid").value = this.grid;
    q(".grid").onchange = (e) => {
      this.grid = Math.max(0.01, Number(e.target.value) || 0.5);
      this.applyGizmoOptions();
    };
    q(".ruler").onchange = (e) => {
      this.ruler = e.target.value;
      this.applyGizmoOptions();
    };
    q(".keep").onchange = (e) => (this.keepTool = e.target.checked);
    const shapes = q(".shape-grid");
    for (const t of Object.keys(PRIM_TYPES)) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.shape = t;
      b.textContent = t[0].toUpperCase() + t.slice(1);
      b.onclick = () => {
        this.placing = t;
        this.renderTools();
        this.status(`Click on the ground or an object to rez a ${t} there.`);
      };
      shapes.append(b);
    }
    this.f.onShow = () => this.render();
    this.f.el.querySelector(".close").addEventListener("click", () => this.deselectAll());
    agent.on("object-properties-full", (p) => {
      if (this.selection.some((e) => e.obj.fullId === p.id)) this.renderSoon();
    });
    agent.on("object-updated", (r, o) => {
      if (this.selection.some((e) => e.obj === o)) this.renderSoon();
    });
    this.setupGizmo();
    this.setupKeys();
    world.onFrameExtra = () => this.frame();
    this.renderTools();
  }

  get active() {
    return this.f.open;
  }

  get primary() {
    return this.selection[this.selection.length - 1] || null;
  }

  /** The edit mode in effect: Ctrl / Ctrl+Shift held win over the chosen one. */
  get effectiveMode() {
    return this.held || this.mode;
  }

  get pickFace() {
    return this.tool === "edit" && this.effectiveMode === "face";
  }

  toggle() {
    this.f.toggle();
    if (!this.f.open) this.deselectAll();
  }

  status(t) {
    this.statusEl.textContent = t || "";
  }

  setTool(tool) {
    this.tool = tool;
    if (tool !== "edit") this.held = null;
    this.status(tool === "create" ? `Click on the ground or an object to rez a ${this.placing} there.` : tool === "focus" ? "Click something to look at it." : "");
    this.applyGizmoOptions();
    this.render();
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === "face") {
      this.tab = "texture";
      this.status("Click a face of the selected object; Shift-click adds faces.");
    } else this.status("");
    this.applyGizmoOptions();
    this.render();
  }

  // ---- gizmo -----------------------------------------------------------------------
  setupGizmo() {
    const w = this.world;
    this.proxy = new THREE.Object3D();
    w.scene.add(this.proxy);
    try {
      this.gizmo = new TransformControls(w.camera, w.canvas);
      this.gizmo.setSpace("world");
      this.gizmo.setSize(0.9);
      this.gizmoHelper = this.gizmo.getHelper ? this.gizmo.getHelper() : this.gizmo;
      w.scene.add(this.gizmoHelper);
      this.gizmo.addEventListener("dragging-changed", (e) => {
        this.dragging = e.value;
        if (e.value) this.beginDrag();
        else this.commitTransform(true);
      });
      this.gizmo.addEventListener("objectChange", () => this.commitTransform(false));
    } catch (e) {
      console.warn("transform gizmo unavailable", e);
      this.gizmo = null;
    }
    this.boxes = []; // one outline per selected object
    // Shift on the press that starts a drag: leave a copy behind (as in the desktop viewer)
    this.onCanvasDown = (e) => (this.shiftDown = e.shiftKey);
    w.canvas.addEventListener("pointerdown", this.onCanvasDown, true);
  }

  applyGizmoOptions() {
    const g = this.gizmo;
    if (!g) return;
    const mode = this.effectiveMode;
    if (mode !== "face") g.setMode(mode);
    g.setSpace(this.ruler === "local" ? "local" : "world");
    g.setTranslationSnap(this.snap ? this.grid : null);
    g.setRotationSnap(this.snap ? 15 / DEG : null);
    g.setScaleSnap(this.snap ? this.grid : null);
    const e = this.primary;
    const show = this.tool === "edit" && mode !== "face" && e && this.canModify(e);
    if (show && !g.object) g.attach(this.proxy);
    else if (!show && g.object) g.detach();
    this.renderTools();
  }

  /** Ctrl rotates and Ctrl+Shift stretches while held (not while typing or dragging). */
  setupKeys() {
    const update = (e) => {
      if (!this.active || this.tool !== "edit" || this.dragging) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const held = e.ctrlKey && e.shiftKey ? "scale" : e.ctrlKey ? "rotate" : null;
      if (held === this.held) return;
      this.held = held;
      this.applyGizmoOptions();
    };
    this.onKey = update;
    this.onBlur = () => {
      if (!this.held) return;
      this.held = null;
      this.applyGizmoOptions();
    };
    addEventListener("keydown", update);
    addEventListener("keyup", update);
    addEventListener("blur", this.onBlur);
  }

  /** Throw the window away: its listeners and the outlines in the scene. */
  dispose() {
    removeEventListener("keydown", this.onKey);
    removeEventListener("keyup", this.onKey);
    removeEventListener("blur", this.onBlur);
    this.world.canvas?.removeEventListener("pointerdown", this.onCanvasDown, true);
    this.marquee?.el.remove();
    for (const b of this.boxes || []) b.removeFromParent();
    this.boxes = [];
    this.proxy?.removeFromParent();
    this.gizmoHelper?.removeFromParent();
  }

  /** True while the pointer is over the gizmo (the camera should not orbit). */
  get gizmoHover() {
    return !!(this.gizmo && this.gizmo.object && this.gizmo.axis);
  }

  frame() {
    const e = this.primary;
    if (e && e.group.parent && !this.dragging) {
      e.group.updateWorldMatrix(true, false);
      e.group.getWorldPosition(this.proxy.position);
      e.group.getWorldQuaternion(this.proxy.quaternion);
      const s = e.obj.scale || [1, 1, 1];
      this.proxy.scale.set(s[0], s[1], s[2]);
    }
    // outlines: yellow for the primary, blue for the rest
    while (this.boxes.length < this.selection.length) {
      const b = new THREE.Box3Helper(new THREE.Box3(), 0x60a5fa);
      this.world.scene.add(b);
      this.boxes.push(b);
    }
    this.boxes.forEach((b, i) => {
      const x = this.selection[i];
      if (!x || !x.group.parent) return (b.visible = false);
      b.box.setFromObject(this.editLinked ? x.mesh || x.group : x.group);
      b.visible = !b.box.isEmpty();
      b.material.color.setHex(x === e ? 0xfacc15 : 0x60a5fa);
    });
  }

  /** A drag starts: remember where everything was; Shift leaves copies where they stand. */
  beginDrag() {
    const e = this.primary;
    if (!e) return;
    this.dragStart = { proxy: this.proxy.position.clone(), at: new Map() };
    for (const x of this.selection) this.dragStart.at.set(x, x.group.getWorldPosition(new THREE.Vector3()));
    if (this.shiftDown && this.effectiveMode === "translate") {
      const ids = this.idsIn(e.region).filter((id) => this.selection.some((x) => x.obj.localId === id && this.canModify(x)));
      if (ids.length) {
        this.builder.duplicate(e.region, ids, [0, 0, 0]);
        this.status(`Left ${ids.length === 1 ? "a copy" : `${ids.length} copies`} behind.`);
      }
    }
  }

  /** Send the gizmo's transform (throttled while dragging) and preview it locally. */
  commitTransform(final) {
    const e = this.primary;
    if (!e || !this.canModify(e)) return;
    const mode = this.gizmo.getMode();
    const now = performance.now();
    const send = final || now - (this.lastSend || 0) >= 100;
    if (send) this.lastSend = now;
    const place = (x, worldPos, worldRot, sc) => {
      const parent = x.group.parent;
      parent.updateWorldMatrix(true, false);
      const pos = parent.worldToLocal(worldPos.clone());
      const pq = new THREE.Quaternion();
      parent.getWorldQuaternion(pq);
      const rot = worldRot ? pq.invert().multiply(worldRot.clone()) : null;
      x.group.position.copy(pos);
      if (rot) x.group.quaternion.copy(rot);
      if (sc && x.mesh && !x.rigged) x.mesh.scale.set(sc.x, sc.y, sc.z);
      if (!send) return;
      const upd = {};
      if (mode === "translate") upd.position = [pos.x, pos.y, pos.z];
      if (mode === "rotate" && rot) upd.rotation = [rot.x, rot.y, rot.z, rot.w];
      if (mode === "scale" && sc) upd.scale = [sc.x, sc.y, sc.z];
      this.builder.transform(x.region, x.obj.localId, upd, !this.editLinked && !x.obj.parentId);
    };
    place(e, this.proxy.position, mode === "rotate" ? this.proxy.quaternion : null, mode === "scale" ? this.proxy.scale : null);
    // a move takes the rest of the selection along
    if (mode === "translate" && this.dragStart) {
      const delta = this.proxy.position.clone().sub(this.dragStart.proxy);
      for (const x of this.selection) {
        if (x === e || !this.canModify(x) || !this.dragStart.at.has(x)) continue;
        place(x, this.dragStart.at.get(x).clone().add(delta), null, null);
      }
    }
    if (final) {
      this.dragStart = null;
      this.renderSoon();
    }
  }

  // ---- selection -------------------------------------------------------------------
  canModify(e) {
    return !!(e.obj.flags & OBJ_FLAG.MODIFY);
  }

  /** Local ids of the selection in one region. */
  idsIn(region) {
    return this.selection.filter((x) => x.region === region).map((x) => x.obj.localId);
  }

  /** Called by the world click handler while the window is open; returns true if handled. */
  handleClick(hit, ev) {
    if (!this.active) return false;
    if (this.tool === "focus") {
      if (hit?.point) this.world.focusOn(hit.point);
      return true;
    }
    if (this.tool === "create") {
      if (!hit) return true;
      const r = hit.entry ? hit.entry.region : this.agent.region;
      const n = this.world.regionNode(r);
      const local = n.group.worldToLocal(hit.point.clone());
      this.builder.create(this.placing, [local.x, local.y, local.z], r);
      this.status(`Created a ${this.placing}. It will be selected when it appears.`);
      this.expectNew = performance.now();
      if (!this.keepTool && !ev.shiftKey) this.tool = "edit";
      this.applyGizmoOptions();
      this.render();
      return true;
    }
    if (!hit?.entry || hit.entry.obj.pcode === PCODE_AVATAR || this.isAttachedToAvatar(hit.entry) && !this.isMine(hit.entry)) {
      if (!ev.shiftKey) this.deselectAll();
      return true;
    }
    if (this.pickFace && this.primary && this.world.rootOf(hit.entry) === this.world.rootOf(this.primary)) {
      if (hit.entry !== this.primary) this.selectEntry(hit.entry, false);
      this.face = hit.face;
      this.tab = "texture";
      this.render();
      return true;
    }
    const e = this.editLinked ? hit.entry : this.world.rootOf(hit.entry);
    if (ev.shiftKey && this.selection.includes(e)) this.unselect(e);
    else this.selectEntry(e, ev.shiftKey);
    return true;
  }

  isAttachedToAvatar(e) {
    const p = this.world.parentEntry(this.world.rootOf(e));
    return !!p && p.obj.pcode === PCODE_AVATAR;
  }

  isMine(e) {
    return ownedBy(this.world.rootOf(e).obj, this.agent.agentId);
  }

  /** Edit something from the right-click menu: the Edit tool with it selected. */
  edit(e, tab) {
    this.tool = "edit";
    if (this.mode === "face") this.mode = "translate";
    if (tab) this.tab = tab;
    this.selectEntry(this.editLinked ? e : this.world.rootOf(e), false);
  }

  selectEntry(e, add) {
    const rlv = this.agent.rlv;
    if (rlv && !rlv.canEdit(this.agent.touchInfo(e.region, e.obj))) {
      this.status("You can't edit that at the moment (RLV).");
      return;
    }
    if (!add) this.deselectAll(false);
    const i = this.selection.indexOf(e);
    if (i >= 0) this.selection.splice(i, 1);
    this.selection.push(e);
    this.builder.select(e.region, [e.obj.localId]);
    this.face = -1;
    this.afterSelect();
  }

  /** Select many at once (the rectangle). */
  selectMany(entries, add) {
    if (!add) this.deselectAll(false);
    const byRegion = new Map();
    for (const e of entries) {
      if (this.selection.includes(e)) continue;
      this.selection.push(e);
      if (!byRegion.has(e.region)) byRegion.set(e.region, []);
      byRegion.get(e.region).push(e.obj.localId);
    }
    for (const [r, ids] of byRegion) this.builder.select(r, ids);
    this.afterSelect();
  }

  unselect(e) {
    const i = this.selection.indexOf(e);
    if (i < 0) return;
    this.selection.splice(i, 1);
    this.builder.deselect(e.region, [e.obj.localId]);
    this.afterSelect();
  }

  afterSelect() {
    this.applyGizmoOptions();
    this.loadCosts();
    this.render();
  }

  deselectAll(renderAfter = true) {
    const byRegion = new Map();
    for (const e of this.selection) {
      if (!byRegion.has(e.region)) byRegion.set(e.region, []);
      byRegion.get(e.region).push(e.obj.localId);
    }
    for (const [r, ids] of byRegion) this.builder.deselect(r, ids);
    this.selection = [];
    this.contentsOf = null;
    this.gizmo?.detach();
    for (const b of this.boxes || []) b.visible = false;
    if (renderAfter) this.render();
  }

  /** A newly created prim of ours shows up: select it (as the desktop viewer does). */
  objectAdded(region, obj) {
    if (!this.active || !this.expectNew || performance.now() - this.expectNew > 8000) return;
    if (obj.pcode !== PCODE_PRIM || obj.parentId || !ownedBy(obj, this.agent.agentId)) return;
    if (!(obj.flags & 0x2)) return; // FLAGS_CREATE_SELECTED
    this.expectNew = 0;
    setTimeout(() => {
      const e = this.world.objects.get(this.world.key(region, obj.localId));
      if (e) this.selectEntry(e, false);
    }, 50);
  }

  objectRemoved(region, obj) {
    const i = this.selection.findIndex((e) => e.obj === obj);
    if (i >= 0) {
      this.selection.splice(i, 1);
      if (!this.selection.length) this.gizmo?.detach();
      this.render();
    }
  }

  // ---- the selection rectangle (a drag over empty space with the Edit tool) ---------
  /** Start a rectangle at a screen point; true if the Edit tool takes the drag. */
  beginMarquee(x, y) {
    if (!this.active || this.tool !== "edit") return false;
    this.marquee = { x0: x, y0: y, el: Object.assign(document.createElement("div"), { className: "bt-marquee" }) };
    document.body.append(this.marquee.el);
    this.moveMarquee(x, y);
    return true;
  }

  moveMarquee(x, y) {
    const m = this.marquee;
    if (!m) return;
    m.x1 = x;
    m.y1 = y;
    Object.assign(m.el.style, { left: `${Math.min(m.x0, x)}px`, top: `${Math.min(m.y0, y)}px`, width: `${Math.abs(x - m.x0)}px`, height: `${Math.abs(y - m.y0)}px` });
  }

  /** Select the objects whose centre is inside the rectangle (Shift adds to the selection). */
  endMarquee(add) {
    const m = this.marquee;
    this.marquee = null;
    if (!m) return;
    m.el.remove();
    const [l, r] = [Math.min(m.x0, m.x1), Math.max(m.x0, m.x1)];
    const [t, b] = [Math.min(m.y0, m.y1), Math.max(m.y0, m.y1)];
    if (r - l < 4 && b - t < 4) return;
    const rect = this.world.canvas.getBoundingClientRect();
    const cam = this.world.camera;
    const v = new THREE.Vector3();
    const found = [];
    for (const e of this.world.objects.values()) {
      if (e.obj.pcode !== PCODE_PRIM || !e.group.parent) continue;
      if (!this.editLinked && e.obj.parentId) continue; // roots only
      if (this.isAttachedToAvatar(e)) continue;
      e.group.getWorldPosition(v);
      v.project(cam);
      if (v.z > 1 || v.z < -1) continue; // behind the camera
      const sx = rect.left + ((v.x + 1) / 2) * rect.width, sy = rect.top + ((1 - v.y) / 2) * rect.height;
      if (sx >= l && sx <= r && sy >= t && sy <= b) found.push(e);
      if (found.length >= 256) break;
    }
    if (found.length) this.selectMany(found, add);
    else if (!add) this.deselectAll();
    this.status(found.length ? `Selected ${found.length} object${found.length === 1 ? "" : "s"}.` : "Nothing there.");
  }

  // ---- counts and land impact --------------------------------------------------------
  /** Objects and prims in the selection, as the desktop viewer counts them. */
  counts() {
    const roots = new Set(this.selection.map((e) => this.world.rootOf(e)));
    let prims = 0;
    if (this.editLinked) prims = this.selection.length;
    else for (const e of this.world.objects.values()) if (e.obj.pcode === PCODE_PRIM && roots.has(this.world.rootOf(e))) prims++;
    return { objects: roots.size, prims, roots: [...roots] };
  }

  async loadCosts() {
    const { roots } = this.counts();
    const want = roots.filter((e) => !this.costs.has(e.obj.fullId));
    if (!want.length) return;
    try {
      const got = await this.builder.costs(want[0].region, want.map((e) => e.obj.fullId));
      for (const [id, c] of Object.entries(got)) this.costs.set(id, c);
      this.renderCount();
    } catch {}
  }

  renderCount() {
    if (!this.selection.length) return (this.countEl.textContent = this.tool === "edit" ? "Nothing selected" : "");
    const { objects, prims, roots } = this.counts();
    const li = roots.reduce((s, e) => s + (this.costs.get(e.obj.fullId)?.landImpact || 0), 0);
    this.countEl.textContent = `Selected: ${objects} object${objects === 1 ? "" : "s"}, ${prims} prim${prims === 1 ? "" : "s"}${li ? ` · Land impact ${Math.ceil(li)}` : ""}`;
  }

  // ---- rendering -------------------------------------------------------------------
  renderSoon() {
    clearTimeout(this.rt);
    this.rt = setTimeout(() => this.render(), 120);
  }

  renderTools() {
    const body = this.f.body;
    for (const b of body.querySelectorAll("[data-tool]")) b.classList.toggle("active", b.dataset.tool === this.tool);
    for (const b of body.querySelectorAll("[data-mode]")) {
      b.classList.toggle("active", b.dataset.mode === this.effectiveMode);
      b.classList.toggle("held", b.dataset.mode === this.held);
    }
    for (const b of body.querySelectorAll("[data-shape]")) b.classList.toggle("active", b.dataset.shape === this.placing);
    body.querySelector(".bt-edit").hidden = this.tool !== "edit";
    body.querySelector(".bt-create").hidden = this.tool !== "create";
    const tabs = this.tool === "edit";
    body.querySelector(".build-tabs").hidden = !tabs;
    this.bodyEl.hidden = !tabs;
    body.querySelector(".bt-grid").classList.toggle("muted", !this.snap);
  }

  render() {
    this.renderTools();
    this.renderCount();
    if (this.tool !== "edit") return;
    for (const b of this.f.body.querySelectorAll(".build-tabs .tab")) b.classList.toggle("active", b.dataset.tab === this.tab);
    // keep the field being typed in: redraw only when the focus isn't in the tab
    if (this.bodyEl.contains(document.activeElement) && document.activeElement.matches("input:not([type=checkbox]):not([type=radio]), textarea") && this.renderedFor === this.primary && this.renderedTab === this.tab) return;
    const el = this.bodyEl;
    const e = this.primary;
    this.renderedFor = e;
    this.renderedTab = this.tab;
    if (!e) {
      el.innerHTML = `<p class="muted">Click an object to select it. Shift-click adds or removes; drag over empty space to select everything in the rectangle; tick “Edit linked” for single prims of a link set.</p>
        <p class="small muted">Hold Ctrl to rotate, Ctrl+Shift to stretch. Shift-drag an arrow to leave a copy behind. Ctrl+D duplicates, Ctrl+L links, Ctrl+Shift+L unlinks, Delete deletes.</p>`;
      return;
    }
    if (this.tab === "general") this.renderGeneral(el, e);
    else if (this.tab === "object") this.renderObject(el, e);
    else if (this.tab === "features") this.renderFeatures(el, e);
    else if (this.tab === "texture") this.renderTexture(el, e);
    else this.renderContent(el, e);
  }

  // ---- General -----------------------------------------------------------------------
  renderGeneral(el, e) {
    const p = this.builder.properties.get(e.obj.fullId);
    const can = this.canModify(e);
    const mine = p ? p.owner === this.agent.agentId : ownedBy(e.obj, this.agent.agentId);
    const dis = can ? "" : "disabled";
    const perms = (m) => (m === undefined ? "…" : [has(m, PERM.MODIFY) && "Modify", has(m, PERM.COPY) && "Copy", has(m, PERM.TRANSFER) && "Transfer"].filter(Boolean).join(", ") || "nothing");
    const who = (id, cls) => (id && id !== NULL_UUID ? `<a href="#" class="${cls}">${esc(this.agent.nameOf(id))}</a>` : "…");
    const groups = this.agent.groups || [];
    const g = p?.group || NULL_UUID;
    const sale = p?.saleType || 0;
    const shared = has(p?.groupMask, PERM.MODIFY);
    el.innerHTML = `
      <div class="fgrid bt-fgrid">
        <label>Name <input class="name" maxlength="63" ${dis} /></label>
        <label>Description <input class="desc" maxlength="127" ${dis} /></label>
      </div>
      <dl class="bt-kv small">
        <dt>Creator</dt><dd>${who(p?.creator, "creator")}</dd>
        <dt>Owner</dt><dd>${who(p?.owner || e.obj.ownerId, "owner")}</dd>
        ${p?.lastOwner && p.lastOwner !== NULL_UUID && p.lastOwner !== p.owner ? `<dt>Last owner</dt><dd>${who(p.lastOwner, "last")}</dd>` : ""}
        ${p?.created ? `<dt>Created</dt><dd>${esc(new Date(p.created * 1000).toLocaleString())}</dd>` : ""}
        <dt>Key</dt><dd><code class="small">${esc(e.obj.fullId)}</code> <button type="button" class="copykey link">Copy</button></dd>
      </dl>
      <div class="fgrid bt-fgrid">
        <label>Group <select class="group" ${mine ? "" : "disabled"}><option value="${NULL_UUID}">None</option>${groups.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}${g !== NULL_UUID && !groups.some((x) => x.id === g) ? `<option value="${g}">${esc(this.agent.nameOf(g))}</option>` : ""}</select></label>
        <label>Click to <select class="click" ${dis}>${CLICK_ACTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
      </div>
      <fieldset class="bt-perms" ${mine ? "" : "disabled"}>
        <legend>Permissions</legend>
        <p class="small muted">You can: ${esc(perms(p?.ownerMask))}</p>
        <div class="checks">
          <label class="check"><input type="checkbox" class="share" ${shared ? "checked" : ""} /> Share with group</label>
          <label class="check"><input type="checkbox" class="anymove" ${has(p?.everyoneMask, PERM.MOVE) ? "checked" : ""} /> Anyone can move</label>
          <label class="check"><input type="checkbox" class="anycopy" ${has(p?.everyoneMask, PERM.COPY) ? "checked" : ""} /> Anyone can copy</label>
          <label class="check"><input type="checkbox" class="search" ${e.obj.flags & OBJ_FLAG.INCLUDE_IN_SEARCH ? "checked" : ""} /> Show in search</label>
        </div>
        <div class="row bt-sale">
          <label class="check"><input type="checkbox" class="forsale" ${sale ? "checked" : ""} /> For sale</label>
          <label>L$ <input type="number" class="price sz-num" min="0" step="1" value="${p?.salePrice ?? 10}" ${sale ? "" : "disabled"} /></label>
          <select class="saletype" ${sale ? "" : "disabled"}>${SALE_TYPES.map(([v, l]) => `<option value="${v}" ${v === (sale || 2) ? "selected" : ""}>${l}</option>`).join("")}</select>
        </div>
        <p class="small muted">Next owner can:</p>
        <div class="checks">
          <label class="check"><input type="checkbox" class="nmod" ${has(p?.nextOwnerMask, PERM.MODIFY) ? "checked" : ""} /> Modify</label>
          <label class="check"><input type="checkbox" class="ncopy" ${has(p?.nextOwnerMask, PERM.COPY) ? "checked" : ""} /> Copy</label>
          <label class="check"><input type="checkbox" class="ntrans" ${has(p?.nextOwnerMask, PERM.TRANSFER) ? "checked" : ""} /> Transfer</label>
        </div>
      </fieldset>
      <p class="small muted">${this.selection.length} selected${e.obj.parentId ? " (a child prim)" : ""}${can ? "" : " — you can't modify this object"}</p>
      <div class="btn-grid">
        <button type="button" class="take">Take</button><button type="button" class="copy">Take copy</button>
        <button type="button" class="dup" ${dis}>Duplicate</button><button type="button" class="del">Delete</button>
        <button type="button" class="link" ${this.selection.length > 1 ? "" : "disabled"}>Link</button><button type="button" class="unlink">Unlink</button>
        <button type="button" class="desel">Deselect</button>
      </div>`;
    const q = (c) => el.querySelector("." + c);
    const name = q("name"), desc = q("desc");
    name.value = p?.name ?? "";
    desc.value = p?.description ?? "";
    name.onchange = () => this.builder.setName(e.region, e.obj.localId, name.value);
    desc.onchange = () => this.builder.setDescription(e.region, e.obj.localId, desc.value);
    for (const [cls, id] of [["creator", p?.creator], ["owner", p?.owner || e.obj.ownerId], ["last", p?.lastOwner]]) {
      const a = q(cls);
      if (a) a.onclick = (ev) => (ev.preventDefault(), this.showProfile?.(id, this.agent.nameOf(id)));
    }
    q("copykey").onclick = () => navigator.clipboard?.writeText(e.obj.fullId).then(() => this.status("Copied the key."), () => {});
    q("group").value = g;
    q("click").value = String(e.obj.clickAction || 0);
    const ids = () => this.idsIn(e.region);
    const after = () => setTimeout(() => this.builder.select(e.region, ids()), 400); // the simulator sends the new properties
    q("group").onchange = () => (this.builder.setGroup(e.region, ids(), q("group").value), after());
    q("click").onchange = () => this.builder.setClickAction(e.region, ids(), Number(q("click").value));
    const perm = (cls, field, mask) => (q(cls).onchange = () => (this.builder.setPermissions(e.region, ids(), field, q(cls).checked, mask), after()));
    perm("share", PERM_FIELD.GROUP, PERM.MODIFY | PERM.MOVE | PERM.COPY);
    perm("anymove", PERM_FIELD.EVERYONE, PERM.MOVE);
    perm("anycopy", PERM_FIELD.EVERYONE, PERM.COPY);
    perm("nmod", PERM_FIELD.NEXT_OWNER, PERM.MODIFY);
    perm("ncopy", PERM_FIELD.NEXT_OWNER, PERM.COPY);
    perm("ntrans", PERM_FIELD.NEXT_OWNER, PERM.TRANSFER);
    q("search").onchange = () => this.builder.setIncludeInSearch(e.region, ids(), q("search").checked);
    const saleUpd = () => {
      const on = q("forsale").checked;
      q("price").disabled = q("saletype").disabled = !on;
      this.builder.setSale(e.region, ids(), on ? Number(q("saletype").value) : 0, Number(q("price").value) || 0);
      after();
    };
    q("forsale").onchange = q("price").onchange = q("saletype").onchange = saleUpd;
    q("take").onclick = () => {
      this.builder.take(e.region, ids());
      this.deselectAll();
    };
    q("copy").onclick = () => this.builder.takeCopy(e.region, ids());
    q("dup").onclick = () => this.builder.duplicate(e.region, ids());
    q("del").onclick = () => this.deleteSelection();
    q("link").onclick = () => {
      // the last selected object becomes the root
      const list = ids();
      this.builder.link(e.region, [list[list.length - 1], ...list.slice(0, -1)]);
      this.deselectAll();
    };
    q("unlink").onclick = () => {
      this.builder.unlink(e.region, ids());
      this.deselectAll();
    };
    q("desel").onclick = () => this.deselectAll();
  }

  async deleteSelection() {
    const e = this.primary;
    if (!e) return;
    const ids = this.idsIn(e.region);
    if (!(await confirmBox(`Delete ${ids.length} object${ids.length > 1 ? "s" : ""}? They go to your Trash.`, { ok: "Delete" }))) return;
    this.builder.delete(e.region, ids);
    this.deselectAll();
  }

  // ---- Object --------------------------------------------------------------------------
  renderObject(el, e) {
    const o = e.obj;
    const can = this.canModify(e);
    const p = this.builder.properties.get(o.fullId);
    const isPrim = o.pcode === PCODE_PRIM && !(o.extra?.sculpt);
    const vp = o.volume;
    const type = primTypeOf(vp);
    const circle = (vp.pathCurve & 0xf0) === 0x20;
    const eul = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...(o.rotation || [0, 0, 0, 1])), "ZYX");
    const row3 = (label, cls, vals, step = 0.01) => `<div class="v3"><span>${label}</span>${vals.map((v, i) => `<input type="number" step="${step}" class="${cls}${i}" value="${num(v)}" ${can ? "" : "disabled"} />`).join("")}<span class="cp"><button type="button" class="c-${cls}" title="Copy">C</button><button type="button" class="p-${cls}" title="Paste" ${can && this.clip[cls] ? "" : "disabled"}>P</button></span></div>`;
    const field = (label, cls, value, min, max, step) => `<label class="pfield">${label}<input type="number" class="${cls}" value="${num(value)}" min="${min}" max="${max}" step="${step}" ${can && isPrim ? "" : "disabled"} /></label>`;
    // line paths show taper as 1 - path scale; circle paths have hole size and taper
    const taperX = circle ? vp.pathTaperX : 1 - vp.pathScaleX, taperY = circle ? vp.pathTaperY : 1 - vp.pathScaleY;
    const twistK = circle ? 360 : 180;
    const locked = p ? !has(p.ownerMask, PERM.MOVE) : false;
    el.innerHTML = `
      ${row3("Position", "pos", o.position || [0, 0, 0])}
      ${row3("Size", "size", o.scale || [1, 1, 1])}
      ${row3("Rotation°", "rot", [eul.x * DEG, eul.y * DEG, eul.z * DEG], 1)}
      <div class="checks bt-flags">
        <label class="check" title="Keep it from being moved or changed by mistake"><input type="checkbox" class="lock" ${locked ? "checked" : ""} ${p?.owner === this.agent.agentId ? "" : "disabled"} /> Locked</label>
        <label class="check"><input type="checkbox" class="phys" ${o.flags & OBJ_FLAG.PHYSICS ? "checked" : ""} ${can ? "" : "disabled"} /> Physical</label>
        <label class="check"><input type="checkbox" class="temp" ${o.flags & OBJ_FLAG.TEMPORARY ? "checked" : ""} ${can ? "" : "disabled"} /> Temporary</label>
        <label class="check"><input type="checkbox" class="phan" ${o.flags & OBJ_FLAG.PHANTOM ? "checked" : ""} ${can ? "" : "disabled"} /> Phantom</label>
      </div>
      <div class="row small">
        <label>Material <select class="mat" ${can ? "" : "disabled"}>${MATERIALS.map(([v, l]) => `<option value="${v}" ${o.material === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label>Building block <select class="ptype" ${can && isPrim ? "" : "disabled"}>${Object.keys(PRIM_TYPES).map((t) => `<option ${t === type ? "selected" : ""}>${t}</option>`).join("")}</select></label>
      </div>
      ${isPrim ? `<div class="pgrid">
        ${field("Path cut B", "pb", vp.pathBegin, 0, 0.98, 0.025)}${field("Path cut E", "pe", vp.pathEnd, 0.02, 1, 0.025)}
        ${field("Profile cut B", "cb", vp.profileBegin, 0, 0.98, 0.025)}${field("Profile cut E", "ce", vp.profileEnd, 0.02, 1, 0.025)}
        ${field("Hollow %", "hol", vp.profileHollow * 100, 0, 95, 1)}${field("Skew", "skew", vp.pathSkew, -0.95, 0.95, 0.05)}
        ${field("Twist B°", "tb", vp.pathTwistBegin * twistK, -twistK, twistK, 9)}${field("Twist E°", "te", vp.pathTwist * twistK, -twistK, twistK, 9)}
        ${field("Taper X", "tx", taperX, -1, 1, 0.05)}${field("Taper Y", "ty", taperY, -1, 1, 0.05)}
        ${field("Top shear X", "sx", vp.pathShearX, -0.5, 0.5, 0.05)}${field("Top shear Y", "sy", vp.pathShearY, -0.5, 0.5, 0.05)}
        ${circle ? `${field("Hole size X", "hx", vp.pathScaleX, 0.05, 1, 0.05)}${field("Hole size Y", "hy", vp.pathScaleY, 0.05, 0.5, 0.05)}
        ${field("Radius offset", "ro", vp.pathRadiusOffset, -1, 1, 0.05)}${field("Revolutions", "rev", vp.pathRevolutions, 1, 4, 0.1)}` : ""}
      </div>` : `<p class="small muted">${o.extra?.sculpt?.type === SCULPT_MESH ? "Mesh object" : o.extra?.sculpt ? "Sculpted prim" : "Not a prim"}: shape parameters don't apply.</p>`}`;
    const q = (c) => el.querySelector("." + c);
    const v3 = (c) => [0, 1, 2].map((i) => Number(q(c + i).value));
    const linked = !this.editLinked && !o.parentId;
    const send = {
      pos: (v) => this.builder.transform(e.region, o.localId, { position: v }, linked),
      size: (v) => this.builder.transform(e.region, o.localId, { scale: v }, linked),
      rot: (v) => {
        const qq = new THREE.Quaternion().setFromEuler(new THREE.Euler(v[0] / DEG, v[1] / DEG, v[2] / DEG, "ZYX"));
        this.builder.transform(e.region, o.localId, { rotation: [qq.x, qq.y, qq.z, qq.w] }, linked);
      },
    };
    for (const k of ["pos", "size", "rot"]) {
      for (let i = 0; i < 3; i++) q(k + i).onchange = () => send[k](v3(k));
      q("c-" + k).onclick = () => {
        this.clip[k] = v3(k);
        navigator.clipboard?.writeText(`<${this.clip[k].map((x) => num(x, 4)).join(", ")}>`).catch(() => {});
        this.status(`Copied ${k === "pos" ? "the position" : k === "size" ? "the size" : "the rotation"}.`);
        this.render();
      };
      q("p-" + k).onclick = () => {
        if (!this.clip[k]) return;
        this.clip[k].forEach((v, i) => (q(k + i).value = num(v)));
        send[k](this.clip[k]);
      };
    }
    q("lock").onchange = () => {
      this.builder.setPermissions(e.region, this.idsIn(e.region), PERM_FIELD.OWNER, !q("lock").checked, PERM.MOVE);
      setTimeout(() => this.builder.select(e.region, this.idsIn(e.region)), 400);
    };
    const flags = () => this.builder.setFlags(e.region, o.localId, { physical: q("phys").checked, temporary: q("temp").checked, phantom: q("phan").checked });
    q("phys").onchange = q("temp").onchange = q("phan").onchange = flags;
    q("mat").onchange = () => this.builder.setMaterial(e.region, o.localId, Number(q("mat").value));
    q("ptype").onchange = () => this.builder.setShape(e.region, o.localId, { ...PRIM_TYPES[q("ptype").value] });
    if (!isPrim) return;
    const shape = () => {
      const g = (c) => Number(q(c)?.value ?? 0);
      const next = { ...vp };
      next.pathBegin = g("pb");
      next.pathEnd = Math.max(next.pathBegin + 0.02, g("pe"));
      next.profileBegin = g("cb");
      next.profileEnd = Math.max(next.profileBegin + 0.02, g("ce"));
      next.profileHollow = Math.min(0.95, g("hol") / 100);
      next.pathSkew = g("skew");
      next.pathTwistBegin = g("tb") / twistK;
      next.pathTwist = g("te") / twistK;
      next.pathShearX = g("sx");
      next.pathShearY = g("sy");
      if (circle) {
        next.pathTaperX = g("tx");
        next.pathTaperY = g("ty");
        next.pathScaleX = g("hx");
        next.pathScaleY = g("hy");
        next.pathRadiusOffset = g("ro");
        next.pathRevolutions = g("rev");
      } else {
        next.pathScaleX = 1 - g("tx");
        next.pathScaleY = 1 - g("ty");
      }
      this.builder.setShape(e.region, o.localId, next);
    };
    for (const inp of el.querySelectorAll(".pgrid input")) inp.onchange = shape;
  }

  // ---- Features: flexible path and light ----------------------------------------------
  renderFeatures(el, e) {
    const o = e.obj;
    const can = this.canModify(e);
    const isPrim = o.pcode === PCODE_PRIM;
    const path = o.volume?.pathCurve & 0xf0;
    const flexOk = can && isPrim && !(o.flags & OBJ_FLAG.PHYSICS) && (path === 0x10 || path === 0x80) && o.extra?.sculpt?.type !== SCULPT_MESH;
    const rawFlex = (o.extra?._raw || []).find((x) => x.type === EP_FLEXIBLE);
    const flex = (o.extra?.flexible && decodeFlexible(rawFlex?.data)) || null;
    const fv = flex || { softness: 2, gravity: 0.3, drag: 2, wind: 0, tension: 1, force: [0, 0, 0] };
    const light = o.extra?.light;
    const lc = light?.color || [1, 1, 1, 1];
    const hex = (c) => "#" + c.slice(0, 3).map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
    const nf = (label, cls, v, min, max, step, off) => `<label class="pfield">${label}<input type="number" class="${cls}" value="${num(v, 2)}" min="${min}" max="${max}" step="${step}" ${off ? "disabled" : ""} /></label>`;
    el.innerHTML = `
      <fieldset>
        <legend><label class="check"><input type="checkbox" class="flex" ${flex ? "checked" : ""} ${flexOk ? "" : "disabled"} /> Flexible path</label></legend>
        ${flexOk || flex ? "" : `<p class="small muted">Only prims with a straight path (box, cylinder, prism) that aren't physical can be flexible.</p>`}
        <div class="pgrid">
          ${nf("Softness", "fsoft", fv.softness, 0, 3, 1, !flex)}${nf("Gravity", "fgrav", fv.gravity, -10, 10, 0.5, !flex)}
          ${nf("Drag", "fdrag", fv.drag, 0, 10, 0.5, !flex)}${nf("Wind", "fwind", fv.wind, 0, 10, 0.5, !flex)}
          ${nf("Tension", "ften", fv.tension, 0, 10, 0.5, !flex)}<span></span>
          ${nf("Force X", "ffx", fv.force[0], -10, 10, 0.5, !flex)}${nf("Force Y", "ffy", fv.force[1], -10, 10, 0.5, !flex)}
          ${nf("Force Z", "ffz", fv.force[2], -10, 10, 0.5, !flex)}
        </div>
      </fieldset>
      <fieldset>
        <legend><label class="check"><input type="checkbox" class="light" ${light ? "checked" : ""} ${can ? "" : "disabled"} /> Light</label></legend>
        <div class="pgrid">
          <label class="pfield">Colour <input type="color" class="lcol" value="${hex(lc)}" ${light && can ? "" : "disabled"} /></label>
          ${nf("Intensity", "lint", lc[3] ?? 1, 0, 1, 0.05, !light || !can)}
          ${nf("Radius (m)", "lrad", light?.radius ?? 10, 0, 20, 0.5, !light || !can)}
          ${nf("Falloff", "lfall", light?.falloff ?? 0.75, 0.01, 2, 0.05, !light || !can)}
        </div>
      </fieldset>`;
    const q = (c) => el.querySelector("." + c);
    const n = (c) => Number(q(c).value) || 0;
    const sendFlex = () => {
      const on = q("flex").checked;
      this.builder.setFlexible(e.region, o.localId, on ? {
        softness: Math.max(0, Math.min(3, Math.round(n("fsoft")))), gravity: n("fgrav"), drag: n("fdrag"), wind: n("fwind"), tension: n("ften"), force: [n("ffx"), n("ffy"), n("ffz")],
      } : null, o.volume);
      for (const c of ["fsoft", "fgrav", "fdrag", "fwind", "ften", "ffx", "ffy", "ffz"]) q(c).disabled = !on;
    };
    q("flex").onchange = sendFlex;
    for (const c of ["fsoft", "fgrav", "fdrag", "fwind", "ften", "ffx", "ffy", "ffz"]) q(c).onchange = sendFlex;
    const sendLight = () => {
      const on = q("light").checked;
      const rgb = q("lcol").value.match(/[0-9a-f]{2}/gi).map((x) => parseInt(x, 16) / 255);
      this.builder.setLight(e.region, o.localId, on ? { color: rgb, intensity: n("lint"), radius: n("lrad"), falloff: n("lfall") } : null);
      for (const c of ["lcol", "lint", "lrad", "lfall"]) q(c).disabled = !on;
    };
    for (const c of ["light", "lcol", "lint", "lrad", "lfall"]) q(c).onchange = sendLight;
  }

  // ---- Texture -------------------------------------------------------------------------
  renderTexture(el, e) {
    const o = e.obj;
    const can = this.canModify(e);
    const faces = o.textureEntry?.faces || [];
    const n = Math.max(1, e.numFaces || 1);
    const f = faces[this.face >= 0 ? this.face : 0] || {};
    const hex = (c) => "#" + c.slice(0, 3).map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
    const dis = can ? "" : "disabled";
    el.innerHTML = `
      <div class="row small">
        <label>Face <select class="face"><option value="-1">All faces</option>${Array.from({ length: n }, (_, i) => `<option value="${i}" ${this.face === i ? "selected" : ""}>Face ${i}</option>`).join("")}</select></label>
        <label class="check" title="The Select face mode: click faces in the world"><input type="checkbox" class="pick" ${this.pickFace ? "checked" : ""} /> Select face in world</label>
      </div>
      <div class="row bt-texrow">
        <label class="grow">Texture <input class="tex mono" value="${esc(f.textureId)}" ${dis} /></label>
        <button type="button" class="choose" ${dis}>Choose…</button>
        <button type="button" class="blank" ${dis} title="Plain white">Blank</button>
      </div>
      <div class="pgrid">
        <label class="pfield">Colour <input type="color" class="col" value="${hex(f.color || [1, 1, 1])}" ${dis} /></label>
        <label class="pfield">Transparency % <input type="number" class="alpha" min="0" max="100" value="${Math.round((1 - (f.color?.[3] ?? 1)) * 100)}" ${dis} /></label>
        <label class="pfield">Repeats U <input type="number" class="ru" step="0.1" value="${num(f.repeatU ?? 1)}" ${dis} /></label>
        <label class="pfield">Repeats V <input type="number" class="rv" step="0.1" value="${num(f.repeatV ?? 1)}" ${dis} /></label>
        <label class="pfield">Offset U <input type="number" class="ou" step="0.05" value="${num(f.offsetU ?? 0)}" ${dis} /></label>
        <label class="pfield">Offset V <input type="number" class="ov" step="0.05" value="${num(f.offsetV ?? 0)}" ${dis} /></label>
        <label class="pfield">Rotation° <input type="number" class="rr" step="5" value="${num((f.rotation ?? 0) * DEG, 1)}" ${dis} /></label>
        <label class="pfield">Glow <input type="number" class="glow" step="0.05" min="0" max="1" value="${num(f.glow ?? 0)}" ${dis} /></label>
      </div>
      <label class="check"><input type="checkbox" class="fb" ${f.fullbright ? "checked" : ""} ${dis} /> Full bright</label>
      <p class="small muted">Tip: drag a texture from your inventory onto a face in the world.</p>`;
    const q = (c) => el.querySelector("." + c);
    q("face").onchange = () => {
      this.face = Number(q("face").value);
      this.render();
    };
    q("pick").onchange = () => this.setMode(q("pick").checked ? "face" : "translate");
    q("choose").onclick = async () => {
      const id = await chooseTexture(this.agent, this.world.assets, q("tex").value.trim());
      if (!id) return;
      q("tex").value = id;
      apply();
    };
    q("blank").onclick = () => {
      q("tex").value = "5748decc-f629-461c-9a36-a35a221fe21f"; // the default blank texture
      apply();
    };
    const apply = () => {
      const rgb = q("col").value.match(/[0-9a-f]{2}/gi).map((x) => parseInt(x, 16) / 255);
      this.editFaces(e, this.face, (face) => {
        if (/^[0-9a-f-]{36}$/i.test(q("tex").value.trim())) face.textureId = q("tex").value.trim().toLowerCase();
        face.color = [...rgb, 1 - Number(q("alpha").value) / 100];
        face.repeatU = Number(q("ru").value);
        face.repeatV = Number(q("rv").value);
        face.offsetU = Number(q("ou").value);
        face.offsetV = Number(q("ov").value);
        face.rotation = Number(q("rr").value) / DEG;
        face.glow = Math.max(0, Math.min(1, Number(q("glow").value)));
        face.fullbright = q("fb").checked;
      });
    };
    for (const c of ["tex", "col", "alpha", "ru", "rv", "ou", "ov", "rr", "glow", "fb"]) q(c).onchange = apply;
  }

  // ---- Content -------------------------------------------------------------------------
  renderContent(el, e) {
    const key = e.key;
    const c = this.contentsOf?.key === key ? this.contentsOf : null;
    const can = this.canModify(e);
    el.innerHTML = `<div class="row"><span class="grow small muted">${c?.items ? `${c.items.length} item${c.items.length === 1 ? "" : "s"}` : ""}</span><button type="button" class="reload">Refresh</button></div><ul class="list bt-content"></ul>`;
    const list = el.querySelector(".bt-content");
    el.querySelector(".reload").onclick = () => this.loadContents(e, true);
    if (!c) {
      list.innerHTML = `<li class="muted">Loading…</li>`;
      return this.loadContents(e);
    }
    if (c.error) return (list.innerHTML = `<li class="muted">${esc(c.error)}</li>`);
    if (!c.items) return (list.innerHTML = `<li class="muted">Loading…</li>`);
    if (!c.items.length) return (list.innerHTML = `<li class="muted">This object has no contents.</li>`);
    for (const it of [...c.items].sort((a, b) => a.name.localeCompare(b.name))) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="name"></span><span class="dist"></span>`;
      li.querySelector(".name").textContent = it.name;
      li.querySelector(".dist").textContent = it.typeName || it.invType || "";
      const copyable = has(it.ownerMask, PERM.COPY) || it.owner === this.agent.agentId;
      const btn = (label, fn, ok = true, title = "") => {
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, disabled: !ok, title });
        b.onclick = fn;
        li.append(b);
      };
      btn("Copy", () => {
        this.builder.copyContent(e.region, e.obj.localId, it.itemId);
        this.status(`"${it.name}" is copied to your inventory.`);
      }, copyable, copyable ? "Copy it to your inventory" : "You can't copy this");
      btn("Delete", async () => {
        if (!(await confirmBox(`Delete "${it.name}" from the object?`, { ok: "Delete" }))) return;
        this.builder.removeContent(e.region, e.obj.localId, it.itemId);
        c.items = c.items.filter((x) => x !== it);
        this.render();
      }, can);
      list.append(li);
    }
  }

  async loadContents(e, force) {
    const key = e.key;
    if (!force && this.contentsOf?.key === key) return;
    this.contentsOf = { key, items: null };
    try {
      const items = await this.builder.contents(e.region, e.obj);
      if (this.contentsOf?.key === key) this.contentsOf.items = items;
    } catch (err) {
      if (this.contentsOf?.key === key) this.contentsOf.error = `The contents did not load: ${err.message}`;
    }
    if (this.primary?.key === key && this.tab === "content") this.render();
  }

  /** Change one face (or all) of an object's texture entry and send it. */
  editFaces(e, face, fn) {
    const o = e.obj;
    if (!this.canModify(e)) return this.toast("Build", "You can't modify this object.");
    const n = Math.max(1, e.numFaces || 1);
    const faces = (o.textureEntry?.faces || []).slice(0, n).map((f) => ({ ...f, color: [...f.color] }));
    while (faces.length < n) faces.push({ ...faces[0], color: [...(faces[0]?.color || [1, 1, 1, 1])] });
    faces.forEach((f, i) => {
      if (face < 0 || face === i) fn(f);
    });
    this.builder.setTextures(e.region, o.localId, faces, n);
    // local preview until the simulator's update arrives
    o.textureEntry = { ...o.textureEntry, faces: faces.concat((o.textureEntry?.faces || []).slice(n)) };
    e.shapeKey = null;
    this.world.updateShape(e);
  }

  /** Drop a texture asset on a face (from the inventory window). */
  applyTextureToFace(e, face, assetId) {
    this.editFaces(e, face, (f) => {
      f.textureId = assetId;
    });
  }
}
