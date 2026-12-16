// The viewer's tool windows for one account: inventory, outfits, search, profile, group,
// and (with 3D graphics) build. Every account has its own set;
// only the set of the account on screen is shown.
import { InventoryUI } from "../ui/inventory-ui.js";
import { OutfitsUI } from "../ui/outfits-ui.js";
import { SearchUI } from "../ui/search-ui.js";
import { ProfileUI } from "../ui/profile-ui.js";
import { GroupUI } from "../ui/groups-ui.js";
import { ProfileEditUI } from "../ui/profile-edit-ui.js";
import { InspectUI } from "../ui/inspect-ui.js";
import { headlessCharacter, HeadlessTextures } from "./headless.js";

// The build window needs three.js, which only the 3D view loads (multi/graphics.js)
let buildModule = null;
const loadBuildUI = () =>
  (buildModule ||= import("../ui/build-ui.js").catch((e) => {
    buildModule = null;
    throw e;
  }));

/**
 * The agent as a tool window sees it, with every listener it adds recorded,
 * so the window can be thrown away without leaving handlers on the agent.
 */
export function scopedAgent(agent) {
  const offs = [];
  const proxy = new Proxy(agent, {
    get(target, prop) {
      if (prop === "on") return (ev, fn) => {
        const off = target.on(ev, fn);
        offs.push(off);
        return off;
      };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
  return { agent: proxy, dispose: () => offs.splice(0).forEach((off) => off()) };
}

export class SessionTools {
  /**
   * @param session  the account (multi/session.js)
   * @param opts     { worldFor(session), toast(title, text, actions, timeout), openIM(session, id), openGroupChat(session, id, name), place(el), maxTextureSize(), editObject(session, entry) }
   */
  constructor(session, opts) {
    this.session = session;
    this.opts = opts;
    this.agent = null;
    this.scope = null;
    this.inventoryUI = null;
    this.outfitsUI = null;
    this.searchUI = null;
    this.profileUI = null;
    this.groupUI = null;
    this.buildUI = null;
    this.buildWorld = null;
    this.buildScope = null;
    this.headlessAssets = null;
    this.visible = true;
    this.wasOpen = new Set();
  }

  /** Windows for this agent (a new login brings a new agent). */
  attach(agent) {
    if (this.agent === agent) return;
    this.dispose();
    this.agent = agent;
    if (!agent?.inventory) return;
    const s = this.session;
    const { toast, openIM, openGroupChat, worldFor } = this.opts;
    const tools = this;
    // the renderer when this account has 3D graphics, else what the windows need without one
    const world = {
      get character() {
        return worldFor(s)?.character || headlessCharacter;
      },
      get assets() {
        return worldFor(s)?.assets || tools.assets();
      },
    };
    const label = () => s.label;
    const sToast = (title, text, actions, timeout) => toast(title, text, actions, timeout, label());
    const chat = { system: (t) => s.system(t), openIM: (id) => openIM(s, id), openGroupChat: (id, name) => openGroupChat?.(s, id, name), pay: (id, name) => this.opts.pay?.(s, { kind: "person", id, name }) };
    this.scope = scopedAgent(agent);
    const a = this.scope.agent;
    this.inventoryUI = new InventoryUI({ agent: a, world, chat, toast: sToast });
    this.inventoryUI.offer = () => {}; // offers are notices of the session (multi/session.js)
    this.outfitsUI = new OutfitsUI({ agent: a, world, toast: sToast });
    this.searchUI = new SearchUI({ agent: a, world, chat, toast: sToast });
    this.profileUI = new ProfileUI({ agent: a, world, chat, toast: sToast, openGroup: (r) => this.showGroup(r) });
    this.groupUI = new GroupUI({ agent: a, world, chat, toast: sToast, showProfile: (id, name) => this.showProfile(id, name) });
    this.profileEditUI = new ProfileEditUI({ agent: a, world, toast: sToast, showProfile: (id, name) => this.showProfile(id, name) });
    // prims the build window has selected stay selected when another window lets go of them
    const keep = (region, localId) => !!this.buildUI?.selection.some((x) => x.region === region && x.obj.localId === localId);
    this.searchUI.keepSelected = this.profileUI.keepSelected = keep;
    this.inspectUI = new InspectUI({
      agent: a,
      toast: sToast,
      showProfile: (id, name) => this.showProfile(id, name),
      edit: (e) => this.opts.editObject?.(s, e),
      keep,
    });
    this.groupUI.titleSuffix = ` — ${s.label}`;
    this.searchUI.openGroup = (id, name) => this.showGroup({ kind: "group", id, name });
    for (const f of this.floaters()) this.adopt(f);
    this.setVisible(this.visible);
  }

  /** A person's profile in its own window (from the People and Friends lists). */
  showProfile(id, name) {
    this.profileUI?.show(id, name);
  }

  /** A group in full, in its own window (from the Groups tab, a profile or search). */
  showGroup(r) {
    this.groupUI?.show(r.id, r.name);
  }

  /** The form for a new group. */
  createGroup() {
    this.groupUI?.showCreate();
  }

  /** The account's name in the window title, and a place over the centre pane (not on the toolbars). */
  adopt(f) {
    const h = f.el.querySelector(".floater-title h2");
    if (h) h.textContent = `${h.textContent} — ${this.session.label}`;
    this.opts.place?.(f.el);
  }

  /** Texture previews without a renderer: one decoder worker, stopped when idle. */
  assets() {
    if (!this.headlessAssets) this.headlessAssets = new HeadlessTextures(this.agent, () => this.opts.maxTextureSize?.() || 1024);
    return this.headlessAssets;
  }


  /** The build window lives with the 3D view: made when the view comes, gone when it goes. */
  syncBuild(world) {
    if (world === this.buildWorld) return;
    this.disposeBuild();
    const a = this.agent;
    if (!world || !a?.builder) return;
    this.buildWorld = world;
    loadBuildUI()
      .then(({ BuildUI }) => this.buildWorld === world && this.agent === a && this.makeBuild(BuildUI, world, a))
      .catch((e) => console.error("[build]", e));
  }

  makeBuild(BuildUI, world, a) {
    this.buildScope = scopedAgent(a);
    const b = this.buildScope.agent;
    this.buildUI = new BuildUI({ agent: b, world, toast: (t, x, acts, to) => this.opts.toast(t, x, acts, to, this.session.label), showProfile: (id, name) => this.showProfile(id, name) });
    b.on("object-added", (r, o) => this.buildUI?.objectAdded(r, o));
    b.on("object-removed", (r, o) => this.buildUI?.objectRemoved(r, o));
    this.adopt(this.buildUI.f);
    if (!this.visible) this.buildUI.f.hide();
  }

  disposeBuild() {
    const world = this.buildWorld;
    this.buildWorld = null; // also stops a build window still loading
    if (!this.buildUI) return;
    try {
      this.buildUI.deselectAll?.();
      this.buildUI.gizmo?.dispose?.();
      this.buildUI.dispose?.();
    } catch {}
    this.buildScope?.dispose();
    this.buildUI.f.el.remove();
    if (world?.onFrameExtra) world.onFrameExtra = null;
    this.buildUI = null;
    this.buildScope = null;
  }

  floaters() {
    return [this.inventoryUI, this.outfitsUI, this.searchUI, this.profileUI, this.groupUI, this.profileEditUI, this.inspectUI, this.buildUI].filter(Boolean).map((u) => u.f);
  }

  /** Show this account's windows (as they were left) or hide them while another account is on screen. */
  setVisible(on) {
    if (on === this.visible && on) return;
    if (!on) {
      for (const f of this.floaters()) {
        if (f.open) this.wasOpen.add(f);
        f.hide();
      }
    } else {
      for (const f of this.floaters()) if (this.wasOpen.has(f)) f.show();
      this.wasOpen.clear();
    }
    this.visible = on;
  }

  dispose() {
    this.disposeBuild();
    this.scope?.dispose();
    this.profileUI?.close();
    this.searchUI?.cancelProfile?.();
    this.groupUI?.close();
    for (const u of [this.inventoryUI, this.outfitsUI, this.searchUI, this.profileUI, this.groupUI]) u?.f.el.remove();
    this.inventoryUI = this.outfitsUI = this.searchUI = this.profileUI = this.groupUI = null;
    this.scope = null;
    this.wasOpen.clear();
    this.headlessAssets?.dispose();
    this.headlessAssets = null;
    this.agent = null;
  }
}
