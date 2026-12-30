// Inventory: folder tree fetched through the FetchInventoryDescendents2 /
// FetchLib2 capabilities (lazily, per folder), kept current from simulator
// updates, plus the actions of the desktop viewer's inventory window: wear /
// take off (Current Outfit Folder links + server-side baking), attach /
// detach, rez, teleport to landmarks, play animations, rename, new folder,
// delete to Trash, empty Trash, and accepting inventory offers. Outfits as in
// the desktop viewer: folders in My Outfits, the outfit you last wore linked
// from the Current Outfit folder (its "base outfit"), wear / add / take off,
// save the current look as a new outfit or into the worn one.
import { stringToBytes } from "../net/codec.js";
import { uuidToBytes, randomUUID, NULL_UUID } from "../net/uuid.js";
import { IM } from "./agent.js";
import { LLSD } from "../net/llsd.js";

export const ASSET = { TEXTURE: 0, SOUND: 1, CALLINGCARD: 2, LANDMARK: 3, CLOTHING: 5, OBJECT: 6, NOTECARD: 7, CATEGORY: 8, LSL_TEXT: 10, BODYPART: 13, ANIMATION: 20, GESTURE: 21, LINK: 24, LINK_FOLDER: 25, MESH: 49, SETTINGS: 56, MATERIAL: 57 };
export const FOLDER = { NONE: -1, TRASH: 14, LOST_FOUND: 16, FAVORITE: 23, CURRENT_OUTFIT: 46, OUTFIT: 47, MY_OUTFITS: 48, ROOT: 8 };
export const WEARABLE_NAMES = ["Shape", "Skin", "Hair", "Eyes", "Shirt", "Pants", "Shoes", "Socks", "Jacket", "Gloves", "Undershirt", "Underpants", "Skirt", "Alpha", "Tattoo", "Physics", "Universal"];
const BODYPART_TYPES = new Set([0, 1, 2, 3]); // shape, skin, hair, eyes: exactly one each
const PERM_COPY = 0x8000;
const PERM_MODIFY = 0x4000;
const PERM_TRANSFER = 0x2000;
const INV_CATEGORY = 8; // inventory type of a folder (a folder link's target)
const WEARABLE_ASSETS = new Set([ASSET.CLOTHING, ASSET.BODYPART, ASSET.OBJECT, ASSET.GESTURE]);

/** Which icon/label category an item belongs to. */
export function itemKind(it) {
  if (it.type === ASSET.LINK || it.type === ASSET.LINK_FOLDER) return "link";
  switch (it.type) {
    case ASSET.TEXTURE: return it.invType === 15 ? "snapshot" : "texture";
    case ASSET.SOUND: return "sound";
    case ASSET.CALLINGCARD: return "callingcard";
    case ASSET.LANDMARK: return "landmark";
    case ASSET.CLOTHING: return "clothing";
    case ASSET.OBJECT: return "object";
    case ASSET.NOTECARD: return "notecard";
    case ASSET.LSL_TEXT: return "script";
    case ASSET.BODYPART: return "bodypart";
    case ASSET.ANIMATION: return "animation";
    case ASSET.GESTURE: return "gesture";
    case ASSET.SETTINGS: return "settings";
    case ASSET.MATERIAL: return "material";
    case ASSET.MESH: return "mesh";
    default: return "other";
  }
}

const s32 = (v) => Number(v ?? 0) | 0;
const u32 = (v) => Number(v ?? 0) >>> 0;

function normItem(x) {
  const p = x.permissions || {};
  const sale = x.sale_info || {};
  return {
    id: x.item_id,
    parent: x.parent_id,
    name: x.name ?? "",
    desc: x.desc ?? "",
    type: s32(x.type),
    invType: s32(x.inv_type),
    flags: u32(x.flags),
    assetId: x.asset_id || x.linked_id || NULL_UUID,
    created: s32(x.created_at),
    owner: p.owner_id || NULL_UUID,
    creator: p.creator_id || NULL_UUID,
    group: p.group_id || NULL_UUID,
    groupOwned: !!p.is_owner_group,
    baseMask: u32(p.base_mask),
    ownerMask: u32(p.owner_mask),
    groupMask: u32(p.group_mask),
    everyoneMask: u32(p.everyone_mask),
    nextOwnerMask: u32(p.next_owner_mask),
    saleType: s32(sale.sale_type),
    salePrice: s32(sale.sale_price),
  };
}

export class Inventory {
  constructor(agent) {
    this.agent = agent;
    this.folders = new Map(); // id -> { id, parent, name, type, version, loaded, loading, library }
    this.items = new Map(); // id -> item
    this.children = new Map(); // folder id -> { folders: Set, items: Set }
    this.root = null;
    this.libRoot = null;
    this.libOwner = null;
    this.cof = null;
    this.trash = null;
    this.myOutfits = null;
    this.listeners = new Set();
    this.changeTimer = null;
    this.wornCache = new Set(); // item ids linked from the COF
    this.pendingLinks = new Set(); // LinkInventoryItem replies still to come (rebake waits for them)
    this.loginTime = Math.floor(Date.now() / 1000);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed() {
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      for (const fn of this.listeners) fn();
    }, 50);
  }

  kids(id) {
    let k = this.children.get(id);
    if (!k) this.children.set(id, (k = { folders: new Set(), items: new Set() }));
    return k;
  }

  // ---- model -------------------------------------------------------------------
  /** Seed from the login response's inventory skeleton. */
  init(login) {
    this.root = login["inventory-root"]?.[0]?.folder_id || null;
    this.libRoot = login["inventory-lib-root"]?.[0]?.folder_id || null;
    this.libOwner = login["inventory-lib-owner"]?.[0]?.agent_id || null;
    for (const f of login["inventory-skeleton"] || []) this.putFolder({ id: f.folder_id, parent: f.parent_id, name: f.name, type: s32(f.type_default), version: s32(f.version) });
    for (const f of login["inventory-skel-lib"] || []) this.putFolder({ id: f.folder_id, parent: f.parent_id, name: f.name, type: s32(f.type_default), version: s32(f.version), library: true });
    if (this.root && !this.folders.has(this.root)) this.putFolder({ id: this.root, parent: NULL_UUID, name: "My Inventory", type: FOLDER.ROOT });
    if (this.libRoot && !this.folders.has(this.libRoot)) this.putFolder({ id: this.libRoot, parent: NULL_UUID, name: "Library", type: FOLDER.ROOT, library: true });
    for (const f of this.folders.values()) {
      if (f.library) continue;
      if (f.type === FOLDER.CURRENT_OUTFIT) this.cof = f.id;
      if (f.type === FOLDER.TRASH) this.trash = f.id;
      if (f.type === FOLDER.MY_OUTFITS) this.myOutfits = f.id;
    }
    this.changed();
  }

  putFolder(f) {
    const prev = this.folders.get(f.id);
    if (prev && prev.parent !== f.parent) this.kids(prev.parent).folders.delete(f.id);
    const merged = Object.assign(prev || { loaded: false, loading: null }, f);
    this.folders.set(f.id, merged);
    if (f.parent && f.parent !== NULL_UUID) this.kids(f.parent).folders.add(f.id);
    return merged;
  }

  putItem(it) {
    const prev = this.items.get(it.id);
    if (prev && prev.parent !== it.parent) this.kids(prev.parent).items.delete(it.id);
    this.items.set(it.id, Object.assign(prev || {}, it));
    this.kids(it.parent).items.add(it.id);
  }

  removeItemLocal(id) {
    const it = this.items.get(id);
    if (!it) return;
    this.kids(it.parent).items.delete(id);
    this.items.delete(id);
  }

  removeFolderLocal(id) {
    const f = this.folders.get(id);
    if (!f) return;
    const k = this.children.get(id);
    if (k) {
      for (const c of [...k.folders]) this.removeFolderLocal(c);
      for (const i of [...k.items]) this.removeItemLocal(i);
    }
    this.kids(f.parent).folders.delete(id);
    this.folders.delete(id);
    this.children.delete(id);
  }

  isUnder(id, ancestor) {
    for (let f = this.folders.get(id); f; f = this.folders.get(f.parent)) if (f.id === ancestor) return true;
    return false;
  }

  // ---- fetching ------------------------------------------------------------------
  capFor(folder) {
    const caps = this.agent.region?.caps || {};
    return folder.library ? caps.FetchLibDescendents2 || caps.FetchInventoryDescendents2 : caps.FetchInventoryDescendents2;
  }

  /** Load a folder's contents (once; `force` refetches). */
  async fetch(id, force = false) {
    const f = this.folders.get(id);
    if (!f) return;
    if (f.loaded && !force) return;
    if (f.loading) return f.loading;
    const cap = this.capFor(f);
    if (!cap) throw new Error("Inventory capability not available yet");
    f.loading = (async () => {
      try {
        const res = await this.agent.caps.llsd(cap, {
          folders: [{ folder_id: LLSD.uuid(id), owner_id: LLSD.uuid(f.library ? this.libOwner : this.agent.agentId), fetch_folders: true, fetch_items: true, sort_order: 1 }],
        });
        for (const fd of res?.folders || []) this.applyFolderContents(fd, f.library);
      } finally {
        f.loading = null;
      }
    })();
    return f.loading;
  }

  applyFolderContents(fd, library) {
    const id = fd.folder_id;
    const f = this.folders.get(id) || this.putFolder({ id, parent: NULL_UUID, name: "?", type: -1, library });
    f.version = s32(fd.version);
    f.loaded = true;
    const k = this.kids(id);
    const seenFolders = new Set(), seenItems = new Set();
    for (const c of fd.categories || []) {
      const cid = c.category_id || c.folder_id;
      seenFolders.add(cid);
      this.putFolder({ id: cid, parent: id, name: c.name, type: s32(c.type_default ?? c.type), library: !!library });
    }
    for (const x of fd.items || []) {
      const it = normItem(x);
      it.parent = id;
      it.library = !!library;
      seenItems.add(it.id);
      this.putItem(it);
    }
    for (const c of [...k.folders]) if (!seenFolders.has(c)) this.removeFolderLocal(c);
    for (const i of [...k.items]) if (!seenItems.has(i)) this.removeItemLocal(i);
    if (id === this.cof) this.refreshWorn();
    this.changed();
  }

  /** Fetch item records by id (FetchInventory2), e.g. the targets of COF links. */
  async fetchItems(ids) {
    const cap = this.agent.region?.caps?.FetchInventory2;
    if (!cap || !ids.length) return;
    const res = await this.agent.caps.llsd(cap, { agent_id: LLSD.uuid(this.agent.agentId), items: ids.map((id) => ({ owner_id: LLSD.uuid(this.agent.agentId), item_id: LLSD.uuid(id) })) });
    for (const x of res?.items || []) this.putItem(normItem(x));
    this.changed();
  }

  /** Load everything below a folder (used by search-in-inventory). */
  async fetchTree(id, limit = 400) {
    const queue = [id];
    let n = 0;
    while (queue.length && n < limit) {
      const fid = queue.shift();
      try {
        await this.fetch(fid);
      } catch {
        continue;
      }
      n++;
      for (const c of this.kids(fid).folders) queue.push(c);
      this.changed();
    }
  }

  // ---- simulator updates ---------------------------------------------------------
  handleMessage(name, b) {
    switch (name) {
      case "BulkUpdateInventory":
        for (const f of b.FolderData || []) {
          if (!f.FolderID || f.FolderID === NULL_UUID) continue;
          this.putFolder({ id: f.FolderID, parent: f.ParentID, name: bytes(f.Name), type: f.Type });
        }
      // fallthrough
      case "UpdateCreateInventoryItem": {
        const list = b.ItemData || b.InventoryData || [];
        for (const d of list) {
          if (!d.ItemID || d.ItemID === NULL_UUID) continue;
          this.putItem({
            id: d.ItemID, parent: d.FolderID, name: bytes(d.Name), desc: bytes(d.Description), type: d.Type, invType: d.InvType,
            flags: d.Flags >>> 0, assetId: d.AssetID, created: d.CreationDate, owner: d.OwnerID, creator: d.CreatorID, group: d.GroupID,
            groupOwned: d.GroupOwned, baseMask: d.BaseMask >>> 0, ownerMask: d.OwnerMask >>> 0, groupMask: d.GroupMask >>> 0,
            everyoneMask: d.EveryoneMask >>> 0, nextOwnerMask: d.NextOwnerMask >>> 0, saleType: d.SaleType, salePrice: d.SalePrice,
          });
          if (d.FolderID === this.cof) this.refreshWorn();
          // for code waiting on an item it asked for (CreateInventoryItem callback ids, derez into a folder)
          this.agent.emit?.("inventory-item", this.items.get(d.ItemID), { callbackId: d.CallbackID, message: name });
        }
        this.changed();
        break;
      }
      case "RemoveInventoryItem":
        for (const d of b.InventoryData || []) this.removeItemLocal(d.ItemID);
        this.changed();
        break;
      default:
        break;
    }
  }

  // ---- worn state ----------------------------------------------------------------
  refreshWorn() {
    this.wornCache = new Set();
    for (const id of this.kids(this.cof).items) {
      const l = this.items.get(id);
      if (l && l.type === ASSET.LINK) this.wornCache.add(l.assetId);
    }
  }

  /** Item ids attached to our avatar (from the attachments' AttachItemID name-values). */
  attachedItemIds() {
    const out = new Set();
    const r = this.agent.region;
    if (!r || this.agent.selfLocalId === undefined) return out;
    for (const o of r.objects.values()) {
      if (o.parentId !== this.agent.selfLocalId) continue;
      const id = o.nameValues?.AttachItemID;
      if (id) out.add(id);
    }
    return out;
  }

  isWorn(it) {
    const target = it.type === ASSET.LINK ? it.assetId : it.id;
    return this.wornCache.has(target) || this.attachedItemIds().has(target);
  }

  resolve(it) {
    return it.type === ASSET.LINK ? this.items.get(it.assetId) || it : it;
  }

  /**
   * The landmarks in the Favorites folder (Firestorm's favorites bar): landmarks
   * and links to landmarks, by name. Links whose landmark isn't loaded yet are fetched.
   */
  async favorites() {
    const id = [...this.folders.values()].find((f) => !f.library && f.type === FOLDER.FAVORITE)?.id;
    if (!id) return [];
    await this.fetch(id);
    const isLandmark = (it) => it.type === ASSET.LANDMARK || (it.type === ASSET.LINK && it.invType === ASSET.LANDMARK);
    const list = [...this.kids(id).items].map((i) => this.items.get(i)).filter((it) => it && isLandmark(it));
    const missing = list.filter((it) => it.type === ASSET.LINK && !this.items.has(it.assetId)).map((it) => it.assetId);
    if (missing.length) await this.fetchItems(missing).catch(() => {});
    return list
      .map((it) => ({ name: it.name || this.resolve(it).name, item: it }))
      .filter((f) => this.resolve(f.item).type === ASSET.LANDMARK)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  // ---- actions -------------------------------------------------------------------
  ad() {
    return { AgentID: this.agent.agentId, SessionID: this.agent.sessionId };
  }

  send(name, blocks) {
    this.agent.region?.circuit.send(name, blocks, true);
  }

  async ensureCof() {
    if (!this.cof) throw new Error("No Current Outfit folder");
    await this.fetch(this.cof, true);
    const targets = [];
    for (const id of this.kids(this.cof).items) {
      const l = this.items.get(id);
      if (l?.type === ASSET.LINK && !this.items.has(l.assetId)) targets.push(l.assetId);
    }
    if (targets.length) await this.fetchItems(targets);
  }

  /**
   * Link an item into the Current Outfit folder. Resolves when the grid has
   * made the link (its reply carries our callback id), or after `timeout`
   * either way: the outfit check in rebake() looks at the folder itself.
   */
  linkToCof(it, timeout = 8000) {
    return this.makeLink(it.id, ASSET.LINK, it.invType, it.name, it.desc || "", timeout);
  }

  makeLink(target, type, invType, name, desc, timeout = 8000) {
    const cb = (crypto.getRandomValues(new Uint32Array(1))[0] >>> 1) || 1;
    const done = new Promise((resolve) => {
      const t = setTimeout(() => {
        off();
        resolve(null);
      }, timeout);
      t.unref?.(); // (Node) a link the grid never answers doesn't keep the process up
      const off = this.agent.on?.("inventory-item", (l, info) => {
        if (info?.callbackId !== cb && !(l && l.parent === this.cof && l.assetId === target)) return;
        clearTimeout(t);
        off();
        resolve(l);
      }) || (() => {});
    });
    this.send("LinkInventoryItem", {
      AgentData: this.ad(),
      InventoryBlock: { CallbackID: cb, FolderID: this.cof, TransactionID: randomUUID(), OldItemID: target, Type: type, InvType: invType, Name: stringToBytes(name), Description: stringToBytes(desc) },
    });
    this.pendingLinks.add(done);
    done.then(() => this.pendingLinks.delete(done));
    return done;
  }

  cofLinksTo(pred) {
    const out = [];
    for (const id of this.kids(this.cof).items) {
      const l = this.items.get(id);
      if (!l || l.type !== ASSET.LINK) continue;
      const t = this.items.get(l.assetId);
      if (pred(l, t)) out.push(l);
    }
    return out;
  }

  removeItems(ids) {
    if (!ids.length) return;
    this.send("RemoveInventoryItem", { AgentData: this.ad(), InventoryData: ids.map((ItemID) => ({ ItemID })) });
    for (const id of ids) this.removeItemLocal(id);
    this.changed();
  }

  /**
   * After changing COF links, ask the simulator to rebake from the new outfit.
   * The links are made and removed by messages the grid answers in its own
   * time, and the simulator bakes the folder *version* it is given: baking
   * before the grid has caught up bakes the old outfit and nothing tries
   * again. So: wait for the links we asked for, then read the folder until it
   * has what should be worn (`want`: item ids linked; `gone`: link ids
   * removed), and only then bake.
   */
  async rebake({ want = [], gone = [], tries = 8, stepMs = 750 } = {}) {
    if (this.pendingLinks.size) await Promise.all([...this.pendingLinks]);
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, i ? stepMs : 400));
      await this.fetch(this.cof, true);
      const linked = new Set(), links = new Set();
      for (const id of this.kids(this.cof).items) {
        const l = this.items.get(id);
        if (!l) continue;
        links.add(id);
        if (l.type === ASSET.LINK) linked.add(l.assetId);
      }
      if (want.every((id) => linked.has(id)) && gone.every((id) => !links.has(id))) break;
    }
    const cap = this.agent.region?.caps?.UpdateAvatarAppearance;
    const v = this.folders.get(this.cof)?.version;
    if (cap && v !== undefined) await this.agent.caps.llsd(cap, { cof_version: v });
  }

  /** RLV says no: tell the user why nothing happened. */
  rlvBlocked(what) {
    this.agent.emit("rlv-blocked", what);
    return false;
  }

  /**
   * Wear clothing/body parts (replace = take off same-type layers first) or
   * attach objects. `bake: false` leaves the rebake to the caller, which
   * gets the changes made (`want`, `gone`) back.
   */
  async wear(items, { replace = true, force = false, bake = true, skipCof = false } = {}) {
    if (!skipCof) await this.ensureCof();
    const rlv = force ? null : this.agent.rlv;
    let appearance = false;
    const want = [], gone = [];
    const linkedNow = new Set(); // asked for in this call: one link per item
    for (const raw of items) {
      const it = this.resolve(raw);
      if (it.type === ASSET.CLOTHING || it.type === ASSET.BODYPART) {
        const wt = it.flags & 0xff;
        const replacing = it.type === ASSET.BODYPART || replace;
        const old = replacing ? this.cofLinksTo((l, t) => t && (t.type === ASSET.CLOTHING || t.type === ASSET.BODYPART) && (t.flags & 0xff) === wt && t.id !== it.id) : [];
        if (rlv && (!rlv.canWear(it) || (it.type === ASSET.CLOTHING && old.some((l) => !rlv.canTakeOff(this.items.get(l.assetId)))))) {
          this.rlvBlocked(`You can't wear ${it.name} at the moment (RLV).`);
          continue;
        }
        if (replacing && old.length) {
          this.removeItems(old.map((l) => l.id));
          gone.push(...old.map((l) => l.id));
        }
        if (!this.wornCache.has(it.id) && !linkedNow.has(it.id)) {
          linkedNow.add(it.id);
          this.linkToCof(it);
        }
        want.push(it.id);
        appearance = true;
      } else if (it.type === ASSET.OBJECT) {
        this.attach(it, 0, !replace, { force });
      } else if (it.type === ASSET.GESTURE) {
        if (!this.wornCache.has(it.id)) this.linkToCof(it);
      }
    }
    if (!bake) return { appearance, want, gone };
    if (appearance) await this.rebake({ want, gone });
    else setTimeout(() => this.fetch(this.cof, true).catch(() => {}), 1500);
    return { appearance, want, gone };
  }

  /** Objects the Current Outfit folder links to that are not attached to us (link targets must be fetched). */
  missingOutfitAttachments() {
    const attached = this.attachedItemIds();
    const out = [];
    for (const l of this.cofLinksTo((l, t) => t && t.type === ASSET.OBJECT)) {
      const t = this.items.get(l.assetId);
      if (!attached.has(t.id) && !out.includes(t)) out.push(t);
    }
    return out;
  }

  /**
   * At login, like the desktop viewer: wear every object of the Current
   * Outfit folder. The simulator restores only some attachments itself
   * (those it remembers from the last session), so anything else in the
   * outfit, such as clothes worn from another viewer, would stay off.
   * Waits for the restored attachments to arrive first, so they are not
   * attached twice.
   */
  async attachOutfitAtLogin({ settleMs = 4000, maxWaitMs = 30000, stepMs = 1000 } = {}) {
    await this.ensureCof();
    this.refreshWorn(); // the links exist: attach() must not link the items again
    const start = Date.now();
    let last = -1, stableSince = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const n = this.agent.selfLocalId === undefined ? -1 : this.attachedItemIds().size;
      if (n !== last) {
        last = n;
        stableSince = Date.now();
      } else if (n >= 0 && Date.now() - stableSince >= settleMs) break;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    const missing = this.missingOutfitAttachments();
    for (const it of missing) this.attach(it, 0, true);
    return missing;
  }

  attach(it, point = 0, add = true, { force = false } = {}) {
    it = this.resolve(it);
    if (!force && this.agent.rlv && !this.agent.rlv.canWear(it, point, add)) return this.rlvBlocked(`You can't attach ${it.name} there at the moment (RLV).`);
    this.send("RezSingleAttachmentFromInv", {
      AgentData: this.ad(),
      ObjectData: {
        ItemID: it.id, OwnerID: this.agent.agentId, AttachmentPt: (point & 0x7f) | (add ? 0x80 : 0),
        ItemFlags: it.flags, GroupMask: it.groupMask, EveryoneMask: it.everyoneMask, NextOwnerMask: it.nextOwnerMask,
        Name: stringToBytes(it.name), Description: stringToBytes(it.desc || ""),
      },
    });
    if (!this.wornCache.has(it.id)) this.linkToCof(it);
  }

  async takeOff(items, { force = false, bake = true, skipCof = false } = {}) {
    if (!skipCof) await this.ensureCof();
    let appearance = false;
    const gone = [];
    for (const raw of items) {
      const it = this.resolve(raw);
      if (it.type === ASSET.BODYPART) continue; // body parts can only be replaced
      if (!force && this.agent.rlv && !this.agent.rlv.canTakeOff(it)) {
        this.rlvBlocked(`${it.name} is locked on (RLV).`);
        continue;
      }
      if (it.type === ASSET.OBJECT) this.send("DetachAttachmentIntoInv", { ObjectData: { AgentID: this.agent.agentId, ItemID: it.id } });
      else if (it.type !== ASSET.GESTURE) appearance = true;
      const links = this.cofLinksTo((l) => l.assetId === it.id).map((l) => l.id);
      this.removeItems(links);
      gone.push(...links);
    }
    if (!bake) return { appearance, gone };
    if (appearance) await this.rebake({ gone });
    return { appearance, gone };
  }

  /**
   * Everything wearable in a folder and its subfolders: clothing, body parts,
   * objects and gestures, links resolved (their targets fetched if needed).
   */
  async folderWearables(id) {
    await this.fetchTree(id, 50);
    const links = [];
    const walk = (fid, out) => {
      for (const i of this.kids(fid).items) {
        const it = this.items.get(i);
        if (it) out.push(it);
      }
      for (const c of this.kids(fid).folders) walk(c, out);
      return out;
    };
    for (const it of walk(id, [])) if (it.type === ASSET.LINK && !this.items.has(it.assetId)) links.push(it.assetId);
    if (links.length) await this.fetchItems(links);
    const seen = new Set();
    const items = [];
    for (const raw of walk(id, [])) {
      const it = this.resolve(raw);
      if (!it || it.type === ASSET.LINK || !WEARABLE_ASSETS.has(it.type) || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    }
    return items;
  }

  /**
   * Wear every wearable in a folder (and its subfolders): replace the outfit,
   * or add to it. Replacing takes off everything worn that the folder doesn't
   * have (clothing, attachments, also ones the Current Outfit folder doesn't
   * list, and gestures), never body parts, which are swapped for the folder's
   * own. The avatar is baked once, when the Current Outfit folder holds the
   * new outfit. `base` (an outfit folder id) becomes the outfit you wear.
   */
  async wearFolder(id, replace, { base } = {}) {
    const items = await this.folderWearables(id);
    await this.ensureCof();
    const want = [], gone = [];
    let appearance = false;
    if (replace) {
      // attachments not in the Current Outfit folder: their records, so they can be taken off
      const unknown = [...this.attachedItemIds()].filter((i) => !this.items.has(i));
      if (unknown.length) await this.fetchItems(unknown).catch(() => {});
      const keep = new Set(items.map((i) => i.id));
      const off = this.wornItems().filter((t) => t.type !== ASSET.BODYPART && !keep.has(t.id));
      if (off.length) {
        const r = await this.takeOff(off, { bake: false, skipCof: true });
        gone.push(...r.gone);
        appearance ||= r.appearance;
      }
    }
    if (base !== undefined) this.setBaseOutfit(base);
    // adding keeps what is on each clothing layer; body parts are always swapped
    const r = await this.wear(items.filter((it) => it.type !== ASSET.OBJECT), { replace, bake: false, skipCof: true });
    want.push(...r.want);
    gone.push(...r.gone);
    appearance ||= r.appearance;
    // objects are added either way (an outfit can hold several on one point;
    // replacing already took off what isn't in it), unless they're on already
    const attached = this.attachedItemIds();
    for (const it of items) if (it.type === ASSET.OBJECT && !attached.has(it.id)) this.attach(it, 0, true);
    if (appearance) await this.rebake({ want, gone });
    else setTimeout(() => this.fetch(this.cof, true).catch(() => {}), 1500);
  }

  // ---- outfits ---------------------------------------------------------------------
  /** The outfits in My Outfits (its subfolders), by name. */
  async listOutfits() {
    if (!this.myOutfits) return [];
    await this.fetch(this.myOutfits);
    return [...this.kids(this.myOutfits).folders]
      .map((id) => this.folders.get(id))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  }

  /** The folder link in the Current Outfit folder naming the outfit you wore, if any. */
  baseOutfitLinks() {
    const out = [];
    for (const id of this.kids(this.cof).items) {
      const l = this.items.get(id);
      if (l?.type === ASSET.LINK_FOLDER) out.push(l);
    }
    return out;
  }

  /** The outfit folder you're wearing (as last worn or saved), or null. */
  currentOutfit() {
    const l = this.baseOutfitLinks()[0];
    const f = l && this.folders.get(l.assetId);
    return f && !(this.trash && this.isUnder(f.id, this.trash)) ? f : null;
  }

  /** Point the Current Outfit folder's outfit link at `id` (null: no outfit). */
  setBaseOutfit(id) {
    const old = this.baseOutfitLinks();
    if (old.length) this.removeItems(old.map((l) => l.id));
    const f = id && this.folders.get(id);
    if (!f || !this.cof) return;
    this.makeLink(f.id, ASSET.LINK_FOLDER, INV_CATEGORY, f.name, "");
  }

  isOutfitFolder(id) {
    const f = this.folders.get(id);
    return !!f && (f.type === FOLDER.OUTFIT || (!!this.myOutfits && f.parent === this.myOutfits));
  }

  /**
   * Wear an outfit (or any folder): replacing takes off clothing and
   * attachments that aren't in it, keeps body parts it has none of, and
   * remembers it as the outfit you're wearing; adding puts it on over what
   * you wear.
   */
  async wearOutfit(id, { replace = true } = {}) {
    await this.wearFolder(id, replace, replace ? { base: this.isOutfitFolder(id) ? id : null } : {});
  }

  /** Take off what an outfit has (never body parts). */
  async takeOffOutfit(id) {
    const items = (await this.folderWearables(id)).filter((it) => it.type !== ASSET.BODYPART && this.isWorn(it));
    if (items.length) await this.takeOff(items);
    if (this.currentOutfit()?.id === id) this.setBaseOutfit(null);
  }

  /** What you wear: the Current Outfit folder's link targets, plus attachments it doesn't list. */
  wornItems() {
    const out = new Map();
    for (const l of this.cofLinksTo((l, t) => t && WEARABLE_ASSETS.has(t.type))) {
      const t = this.items.get(l.assetId);
      out.set(t.id, t);
    }
    for (const id of this.attachedItemIds()) {
      const t = this.items.get(id);
      if (t && !out.has(id)) out.set(id, t);
    }
    return [...out.values()];
  }

  /** Link what you wear into an outfit folder (skipping what it already has). */
  linkWornInto(folder) {
    const have = new Set();
    for (const id of this.kids(folder).items) {
      const it = this.items.get(id);
      if (it) have.add(it.type === ASSET.LINK ? it.assetId : it.id);
    }
    let n = 0;
    for (const t of this.wornItems()) {
      if (have.has(t.id)) continue;
      this.send("LinkInventoryItem", {
        AgentData: this.ad(),
        InventoryBlock: { CallbackID: 0, FolderID: folder, TransactionID: randomUUID(), OldItemID: t.id, Type: ASSET.LINK, InvType: t.invType, Name: stringToBytes(t.name), Description: stringToBytes(t.desc || "") },
      });
      n++;
    }
    return n;
  }

  /** "Save as": a new outfit in My Outfits with links to everything you wear; it becomes the worn outfit. */
  async saveOutfit(name) {
    await this.ensureCof();
    if (!this.myOutfits) this.myOutfits = this.createFolder(this.root, "My Outfits", FOLDER.MY_OUTFITS);
    const id = this.createFolder(this.myOutfits, name, FOLDER.OUTFIT);
    this.linkWornInto(id);
    this.setBaseOutfit(id);
    this.changed();
    return id;
  }

  /**
   * "Save": the outfit becomes what you wear now: links to things you took
   * off go, links to things you put on are added (items kept in the folder
   * itself stay).
   */
  async updateOutfit(id) {
    await this.ensureCof();
    await this.fetch(id, true);
    const worn = new Set(this.wornItems().map((t) => t.id));
    const stale = [];
    for (const i of this.kids(id).items) {
      const it = this.items.get(i);
      if (it?.type === ASSET.LINK && !worn.has(it.assetId)) stale.push(it.id);
    }
    this.removeItems(stale);
    this.linkWornInto(id);
    this.setBaseOutfit(id);
    this.changed();
  }

  /** Delete an outfit (to Trash, with the items kept in it). */
  deleteOutfit(id) {
    if (this.currentOutfit()?.id === id) this.setBaseOutfit(null);
    this.deleteFolder(id);
  }

  /** Rez an object in front of the avatar, or at a region position (drag and drop). */
  rez(raw, { position, region } = {}) {
    if (this.agent.rlv && !this.agent.rlv.canRez()) return this.rlvBlocked("You can't rez objects at the moment (RLV).");
    const it = this.resolve(raw);
    const p = this.agent.position || [128, 128, 30];
    const yaw = this.agent.bodyYaw || 0;
    // The point the object goes to: the one asked for, else 2 m in front of the avatar.
    // It is sent as the end of a zero-length ray marked as the intersection (as
    // ObjectAdd does), so the simulator puts the object there instead of looking
    // for a surface along a short ray: that search fails ("failed to calculate rez
    // position") where the ray meets nothing, as on platforms high above the ground.
    const at = position ? [position[0], position[1], position[2]] : [p[0] + Math.cos(yaw) * 2, p[1] + Math.sin(yaw) * 2, p[2]];
    // The active group goes with it, as the desktop viewer sends it: land that only
    // lets its group build refuses an object rezzed with no group ("the owner of this
    // land does not allow it"), and the object is set to that group.
    (region || this.agent.region)?.circuit.send("RezObject", {
      AgentData: { ...this.ad(), GroupID: this.agent.activeGroup?.id || NULL_UUID },
      RezData: {
        FromTaskID: NULL_UUID, BypassRaycast: 1, RayStart: at, RayEnd: at,
        RayTargetID: NULL_UUID, RayEndIsIntersection: true, RezSelected: false, RemoveItem: !(it.ownerMask & PERM_COPY),
        ItemFlags: it.flags, GroupMask: it.groupMask, EveryoneMask: it.everyoneMask, NextOwnerMask: it.nextOwnerMask,
      },
      InventoryData: {
        ItemID: it.id, FolderID: it.parent, CreatorID: it.creator, OwnerID: it.owner, GroupID: it.group,
        BaseMask: it.baseMask, OwnerMask: it.ownerMask, GroupMask: it.groupMask, EveryoneMask: it.everyoneMask, NextOwnerMask: it.nextOwnerMask,
        GroupOwned: it.groupOwned, TransactionID: NULL_UUID, Type: it.type, InvType: it.invType, Flags: it.flags,
        SaleType: it.saleType, SalePrice: it.salePrice, Name: stringToBytes(it.name), Description: stringToBytes(it.desc || ""), CreationDate: it.created, CRC: 0,
      },
    }, true);
    if (!(it.ownerMask & PERM_COPY)) {
      this.removeItemLocal(it.id);
      this.changed();
    }
  }

  teleportToLandmark(raw) {
    const it = this.resolve(raw);
    if (this.agent.rlv && !this.agent.rlv.canTeleport("landmark")) return this.rlvBlocked("You can't teleport to landmarks at the moment (RLV).");
    this.agent.teleporting = true;
    this.agent.emit("teleport", { state: "start", target: it.name });
    this.send("TeleportLandmarkRequest", { Info: { AgentID: this.agent.agentId, SessionID: this.agent.sessionId, LandmarkID: it.assetId } });
  }

  playAnimation(raw, start = true) {
    const it = this.resolve(raw);
    this.send("AgentAnimation", { AgentData: this.ad(), AnimationList: [{ AnimID: it.assetId, StartAnim: start }], PhysicalAvatarEventList: [] });
  }

  rename(raw, name) {
    const it = this.items.get(raw.id) || raw;
    if (!(it.ownerMask & PERM_MODIFY) && it.type !== ASSET.LINK) throw new Error("You can't rename a no-modify item");
    this.send("UpdateInventoryItem", {
      AgentData: { ...this.ad(), TransactionID: NULL_UUID },
      InventoryData: [{
        ItemID: it.id, FolderID: it.parent, CallbackID: 0, CreatorID: it.creator, OwnerID: it.owner, GroupID: it.group,
        BaseMask: it.baseMask, OwnerMask: it.ownerMask, GroupMask: it.groupMask, EveryoneMask: it.everyoneMask, NextOwnerMask: it.nextOwnerMask,
        GroupOwned: it.groupOwned, TransactionID: NULL_UUID, Type: it.type, InvType: it.invType, Flags: it.flags,
        SaleType: it.saleType, SalePrice: it.salePrice, Name: stringToBytes(name), Description: stringToBytes(it.desc || ""), CreationDate: it.created, CRC: 0,
      }],
    });
    it.name = name;
    this.changed();
  }

  renameFolder(id, name) {
    const f = this.folders.get(id);
    if (!f) return;
    this.send("UpdateInventoryFolder", { AgentData: this.ad(), FolderData: [{ FolderID: id, ParentID: f.parent, Type: f.type, Name: stringToBytes(name) }] });
    f.name = name;
    this.changed();
  }

  createFolder(parent, name, type = FOLDER.NONE) {
    const id = randomUUID();
    this.send("CreateInventoryFolder", { AgentData: this.ad(), FolderData: { FolderID: id, ParentID: parent, Type: type, Name: stringToBytes(name) } });
    const f = this.putFolder({ id, parent, name, type });
    f.loaded = true;
    this.changed();
    return id;
  }

  moveItem(id, folder) {
    this.send("MoveInventoryItem", { AgentData: { ...this.ad(), Stamp: false }, InventoryData: [{ ItemID: id, FolderID: folder, NewName: new Uint8Array(0) }] });
    const it = this.items.get(id);
    if (it) {
      this.kids(it.parent).items.delete(id);
      it.parent = folder;
      this.kids(folder).items.add(id);
    }
    this.changed();
  }

  moveFolder(id, parent) {
    this.send("MoveInventoryFolder", { AgentData: { ...this.ad(), Stamp: false }, InventoryData: [{ FolderID: id, ParentID: parent }] });
    const f = this.folders.get(id);
    if (f) this.putFolder({ id, parent });
    this.changed();
  }

  /** Delete = move to Trash; deleting inside Trash removes for good. */
  deleteItem(id) {
    const it = this.items.get(id);
    if (!it) return;
    if (it.type === ASSET.LINK || (this.trash && this.isUnder(it.parent, this.trash))) this.removeItems([id]);
    else if (this.trash) this.moveItem(id, this.trash);
  }

  deleteFolder(id) {
    const f = this.folders.get(id);
    if (!f || f.type !== FOLDER.NONE && f.type !== FOLDER.OUTFIT) throw new Error("System folders can't be deleted");
    if (this.trash && this.isUnder(id, this.trash)) {
      this.send("RemoveInventoryFolder", { AgentData: this.ad(), FolderData: [{ FolderID: id }] });
      this.removeFolderLocal(id);
      this.changed();
    } else if (this.trash) this.moveFolder(id, this.trash);
  }

  emptyTrash() {
    if (!this.trash) return;
    this.send("PurgeInventoryDescendents", { AgentData: this.ad(), InventoryData: { FolderID: this.trash } });
    const k = this.kids(this.trash);
    for (const c of [...k.folders]) this.removeFolderLocal(c);
    for (const i of [...k.items]) this.removeItemLocal(i);
    this.changed();
  }

  /** Give an item (or folder) to another avatar: an inventory-offer IM. */
  give(toId, raw) {
    const it = this.resolve(raw);
    if (!(it.ownerMask & PERM_TRANSFER)) throw new Error("This item is no-transfer");
    const bucket = new Uint8Array(17);
    bucket[0] = it.type & 0xff;
    bucket.set(uuidToBytes(it.id), 1);
    this.agent.sendIM(toId, it.name, { dialog: IM.INVENTORY_OFFERED, sessionId: randomUUID(), bucket });
  }

  /** The account's own top-level system folder for an asset type (Scripts, Notecards…), else the root. */
  folderOfType(type) {
    for (const f of this.folders.values()) if (!f.library && f.type === type && f.parent === this.root) return f.id;
    return this.root;
  }

  /**
   * A new item (CreateInventoryItem), as the inventory's "New script" /
   * "New notecard" make one; resolves to the item when the grid has made it.
   */
  createItem({ folder, type, invType, name, description = "", nextOwnerMask = 0x82000 /* move + transfer */, transactionId = NULL_UUID, wearableType = 0 }, timeout = 20000) {
    const cb = (crypto.getRandomValues(new Uint32Array(1))[0] >>> 1) || 1;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error(`The grid did not make "${name}"`));
      }, timeout);
      const off = this.agent.on("inventory-item", (it, info) => {
        if (!it || (info?.callbackId !== cb && !(it.parent === folder && it.name === name && it.type === type && !info?.callbackId))) return;
        clearTimeout(t);
        off();
        resolve(it);
      });
      this.send("CreateInventoryItem", {
        AgentData: this.ad(),
        InventoryBlock: { CallbackID: cb, FolderID: folder, TransactionID: transactionId, NextOwnerMask: nextOwnerMask >>> 0, Type: type, InvType: invType, WearableType: wearableType, Name: stringToBytes(name), Description: stringToBytes(description) },
      });
    });
  }

  /**
   * Save an item (UpdateInventoryItem): a new name or description, and with
   * `transactionId` the asset uploaded under it, which is how the desktop
   * viewer saves an edited wearable (`assetId`: that upload's asset id, kept
   * here at once). Resolves to the item when the grid answers, or after
   * `timeout` either way: not every grid answers.
   */
  updateItem(raw, { name, description, transactionId = NULL_UUID, assetId } = {}, timeout = 5000) {
    const it = this.items.get(raw.id) || raw;
    if (!(it.ownerMask & PERM_MODIFY)) throw new Error("You can't change a no-modify item");
    if (name !== undefined) it.name = name;
    if (description !== undefined) it.desc = description;
    const cb = (crypto.getRandomValues(new Uint32Array(1))[0] >>> 1) || 1;
    const done = new Promise((resolve) => {
      const t = setTimeout(() => {
        off();
        resolve(it);
      }, timeout);
      t.unref?.();
      const off = this.agent.on?.("inventory-item", (x, info) => {
        if (info?.callbackId !== cb) return;
        clearTimeout(t);
        off();
        resolve(x || it);
      }) || (() => {});
    });
    this.send("UpdateInventoryItem", {
      AgentData: { ...this.ad(), TransactionID: transactionId },
      InventoryData: [{
        ItemID: it.id, FolderID: it.parent, CallbackID: cb, CreatorID: it.creator, OwnerID: it.owner, GroupID: it.group,
        BaseMask: it.baseMask, OwnerMask: it.ownerMask, GroupMask: it.groupMask, EveryoneMask: it.everyoneMask, NextOwnerMask: it.nextOwnerMask,
        GroupOwned: it.groupOwned, TransactionID: transactionId, Type: it.type, InvType: it.invType, Flags: it.flags,
        SaleType: it.saleType, SalePrice: it.salePrice, Name: stringToBytes(it.name), Description: stringToBytes(it.desc || ""), CreationDate: it.created, CRC: 0,
      }],
    });
    if (assetId) it.assetId = assetId;
    this.changed();
    return done;
  }

  /**
   * After a worn wearable was saved: make its Current Outfit link anew and
   * rebake. A new link gives the folder a new version, which is how the bake
   * service learns that the outfit changed (the desktop viewer does the same).
   * False when the item is not worn.
   */
  async rewear(raw) {
    const it = this.resolve(raw);
    await this.ensureCof();
    const old = this.cofLinksTo((l) => l.assetId === it.id).map((l) => l.id);
    if (!old.length) return false;
    this.linkToCof(it);
    this.removeItems(old);
    await this.rebake({ want: [it.id], gone: old });
    return true;
  }

  /** Accept or decline an inventory offer from an avatar (dialog 4) or object (dialog 9). */
  answerOffer(offer, accept) {
    const fromTask = offer.dialog === IM.TASK_INVENTORY_OFFERED;
    const dialog = accept ? (fromTask ? IM.TASK_INVENTORY_ACCEPTED : IM.INVENTORY_ACCEPTED) : fromTask ? IM.TASK_INVENTORY_DECLINED : IM.INVENTORY_DECLINED;
    let folder = this.root;
    const t = offer.bucket?.[0];
    for (const f of this.folders.values()) if (!f.library && f.type === t && this.folders.get(f.parent)?.id === this.root) folder = f.id;
    if (!accept) folder = this.trash || this.root;
    this.agent.sendIM(offer.fromId, "", { dialog, sessionId: offer.sessionId, bucket: uuidToBytes(folder) });
    if (accept) setTimeout(() => this.fetch(folder, true).catch(() => {}), 1500);
  }
}

function bytes(b) {
  if (!b) return "";
  let e = b.length;
  while (e > 0 && b[e - 1] === 0) e--;
  return new TextDecoder().decode(b.subarray(0, e));
}
