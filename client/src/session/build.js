// Building: create prims, select objects, and send the edits the desktop
// viewer's build tools send (move / rotate / scale, shape, textures, flags,
// name / description, take, delete, duplicate, link / unlink).
import { stringToBytes, bytesToString } from "../net/codec.js";
import { NULL_UUID } from "../net/uuid.js";
import { volumeParamsToRaw, encodeTextureEntry, EP_LIGHT, EP_FLEXIBLE } from "../world/objects.js";
import { parseTaskInventory } from "./asset-text.js";
import { LLSD, parseAny } from "../net/llsd.js";

export const UPD = { POSITION: 0x01, ROTATION: 0x02, SCALE: 0x04, LINKED_SETS: 0x08, UNIFORM: 0x10 };
const DEREZ = { TAKE_COPY: 1, TAKE: 4, TRASH: 6 };

const BASE = { pathBegin: 0, pathEnd: 1, pathScaleX: 1, pathScaleY: 1, pathShearX: 0, pathShearY: 0, pathTwist: 0, pathTwistBegin: 0, pathRadiusOffset: 0, pathTaperX: 0, pathTaperY: 0, pathRevolutions: 1, pathSkew: 0, profileBegin: 0, profileEnd: 1, profileHollow: 0 };
/** Prim presets of the build tool: profile / path curve and default hole size. */
export const PRIM_TYPES = {
  box: { ...BASE, profileCurve: 0x01, pathCurve: 0x10 },
  cylinder: { ...BASE, profileCurve: 0x00, pathCurve: 0x10 },
  prism: { ...BASE, profileCurve: 0x03, pathCurve: 0x10 },
  sphere: { ...BASE, profileCurve: 0x05, pathCurve: 0x20 },
  torus: { ...BASE, profileCurve: 0x00, pathCurve: 0x20, pathScaleY: 0.25 },
  tube: { ...BASE, profileCurve: 0x01, pathCurve: 0x20, pathScaleY: 0.25 },
  ring: { ...BASE, profileCurve: 0x03, pathCurve: 0x20, pathScaleY: 0.25 },
};

/** Which preset a set of volume params is (for the type dropdown). */
export function primTypeOf(vp) {
  const prof = vp.profileCurve & 0x0f, path = vp.pathCurve & 0xf0;
  if (path === 0x20 || path === 0x30) {
    if (prof === 0x05) return "sphere";
    if (prof === 0x01) return "tube";
    if (prof >= 0x02 && prof <= 0x04) return "ring";
    return "torus";
  }
  if (prof === 0x00) return "cylinder";
  if (prof >= 0x02 && prof <= 0x04) return "prism";
  return "box";
}

export const MATERIALS = [[0, "Stone"], [1, "Metal"], [2, "Glass"], [3, "Wood"], [4, "Flesh"], [5, "Plastic"], [6, "Rubber"]];

export class Builder {
  constructor(agent) {
    this.agent = agent;
    this.properties = new Map(); // object uuid -> ObjectProperties
    agent.on("object-properties-full", (p) => this.properties.set(p.id, p));
  }

  ad() {
    return { AgentID: this.agent.agentId, SessionID: this.agent.sessionId };
  }

  circuit(region) {
    return (region || this.agent.region).circuit;
  }

  /** Rez a new prim at a region position (with the given preset). */
  create(type, position, region) {
    if (this.agent.rlv && !this.agent.rlv.canRez()) return this.agent.emit("rlv-blocked", "You can't rez objects at the moment (RLV).");
    const vp = PRIM_TYPES[type] || PRIM_TYPES.box;
    const raw = volumeParamsToRaw(vp);
    const p = [position[0], position[1], position[2] + 0.25];
    this.circuit(region).send("ObjectAdd", {
      AgentData: { ...this.ad(), GroupID: this.agent.activeGroup?.id || NULL_UUID }, // the active group, as the desktop viewer sends it
      ObjectData: {
        PCode: 9, Material: 3, AddFlags: 0x2 /* create selected */, ...raw,
        BypassRaycast: 1, RayStart: p, RayEnd: p, RayTargetID: NULL_UUID, RayEndIsIntersection: 0,
        Scale: [0.5, 0.5, 0.5], Rotation: [0, 0, 0, 1], State: 0,
      },
    }, true);
  }

  select(region, localIds) {
    this.circuit(region).send("ObjectSelect", { AgentData: this.ad(), ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  deselect(region, localIds) {
    if (!localIds.length) return;
    this.circuit(region).send("ObjectDeselect", { AgentData: this.ad(), ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  /**
   * Move / rotate / scale. `linked` moves the whole link set (root only);
   * position is region-local for roots and parent-relative for children.
   */
  transform(region, localId, { position, rotation, scale }, linked = true) {
    let type = 0;
    const parts = [];
    const vec = (v) => {
      const b = new Uint8Array(12);
      const dv = new DataView(b.buffer);
      v.forEach((x, i) => dv.setFloat32(i * 4, x, true));
      return b;
    };
    if (position) {
      type |= UPD.POSITION;
      parts.push(vec(position));
    }
    if (rotation) {
      type |= UPD.ROTATION;
      let [x, y, z, w] = rotation;
      if (w < 0) [x, y, z] = [-x, -y, -z];
      parts.push(vec([x, y, z]));
    }
    if (scale) {
      type |= UPD.SCALE;
      parts.push(vec(scale.map((s) => Math.max(0.01, Math.min(64, s)))));
    }
    if (linked) type |= UPD.LINKED_SETS;
    const data = new Uint8Array(parts.length * 12);
    parts.forEach((p, i) => data.set(p, i * 12));
    this.circuit(region).send("MultipleObjectUpdate", { AgentData: this.ad(), ObjectData: [{ ObjectLocalID: localId, Type: type, Data: data }] }, true);
  }

  setShape(region, localId, vp) {
    this.circuit(region).send("ObjectShape", { AgentData: this.ad(), ObjectData: [{ ObjectLocalID: localId, ...volumeParamsToRaw(vp) }] }, true);
  }

  setTextures(region, localId, faces, numFaces) {
    this.circuit(region).send("ObjectImage", { AgentData: this.ad(), ObjectData: [{ ObjectLocalID: localId, MediaURL: new Uint8Array(0), TextureEntry: encodeTextureEntry(faces, numFaces) }] }, true);
  }

  /**
   * glTF (PBR) materials, face by face, through the region's ModifyMaterialParams
   * capability, as the desktop viewer's build tool sends them. Each update is
   * { objectId, face, assetId?, json }: `assetId` puts a material asset on the
   * face (the null id takes it off); `json` is the face's whole override
   * (gltf-materials.js overrideToJson; "" for none).
   */
  async modifyMaterials(region, updates) {
    const cap = (region || this.agent.region)?.caps?.ModifyMaterialParams;
    if (!cap) throw new Error("this region does not take PBR materials");
    const body = updates.map((u) => ({ object_id: LLSD.uuid(u.objectId), side: LLSD.int(u.face), ...(u.assetId ? { asset_id: LLSD.uuid(u.assetId) } : {}), gltf_json: u.json || "" }));
    const res = await this.agent.caps.llsd(cap, body);
    if (res && res.success === false) throw new Error(String(res.message || "the grid refused the material"));
  }

  setFlags(region, localId, { physical, temporary, phantom }) {
    this.circuit(region).send("ObjectFlagUpdate", {
      AgentData: { ...this.ad(), ObjectLocalID: localId, UsePhysics: !!physical, IsTemporary: !!temporary, IsPhantom: !!phantom, CastsShadows: false },
      ExtraPhysics: [],
    }, true);
  }

  setMaterial(region, localId, material) {
    this.circuit(region).send("ObjectMaterial", { AgentData: this.ad(), ObjectData: [{ ObjectLocalID: localId, Material: material }] }, true);
  }

  setName(region, localId, name) {
    this.circuit(region).send("ObjectName", { AgentData: this.ad(), ObjectData: [{ LocalID: localId, Name: stringToBytes(name) }] }, true);
  }

  setDescription(region, localId, desc) {
    this.circuit(region).send("ObjectDescription", { AgentData: this.ad(), ObjectData: [{ LocalID: localId, Description: stringToBytes(desc) }] }, true);
  }

  derez(region, localIds, destination, folder = NULL_UUID) {
    this.circuit(region).send("DeRezObject", {
      AgentData: this.ad(),
      AgentBlock: { GroupID: NULL_UUID, Destination: destination, DestinationID: folder, TransactionID: crypto.randomUUID(), PacketCount: 1, PacketNumber: 0 },
      ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })),
    }, true);
  }

  take(region, localIds) {
    this.derez(region, localIds, DEREZ.TAKE);
  }

  takeCopy(region, localIds) {
    this.derez(region, localIds, DEREZ.TAKE_COPY);
  }

  delete(region, localIds) {
    this.derez(region, localIds, DEREZ.TRASH, this.agent.inventory?.trash || NULL_UUID);
  }

  duplicate(region, localIds, offset = [0, 0, 0.5]) {
    this.circuit(region).send("ObjectDuplicate", { AgentData: { ...this.ad(), GroupID: this.agent.activeGroup?.id || NULL_UUID }, SharedData: { Offset: offset, DuplicateFlags: 0x2 }, ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  /** Link: the first id becomes the root (the last object you selected, as in the desktop viewer). */
  link(region, rootFirstIds) {
    this.circuit(region).send("ObjectLink", { AgentData: this.ad(), ObjectData: rootFirstIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  unlink(region, localIds) {
    this.circuit(region).send("ObjectDelink", { AgentData: this.ad(), ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  // ---- what the General tab changes ------------------------------------------------
  /** Turn permission bits on or off: `field` is a PERM_FIELD, `mask` PERM bits. */
  setPermissions(region, localIds, field, on, mask) {
    this.circuit(region).send("ObjectPermissions", {
      AgentData: this.ad(),
      HeaderData: { Override: false },
      ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID, Field: field, Set: on ? 1 : 0, Mask: mask >>> 0 })),
    }, true);
  }

  /** For sale (SALE_TYPE) at a price, or not (type 0). */
  setSale(region, localIds, type, price) {
    this.circuit(region).send("ObjectSaleInfo", { AgentData: this.ad(), ObjectData: localIds.map((LocalID) => ({ LocalID, SaleType: type, SalePrice: Math.max(0, price | 0) })) }, true);
  }

  setClickAction(region, localIds, action) {
    this.circuit(region).send("ObjectClickAction", { AgentData: this.ad(), ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID, ClickAction: action })) }, true);
  }

  /** Set the object's group (one of yours, or none). */
  setGroup(region, localIds, groupId) {
    this.circuit(region).send("ObjectGroup", { AgentData: { ...this.ad(), GroupID: groupId || NULL_UUID }, ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID })) }, true);
  }

  setIncludeInSearch(region, localIds, on) {
    this.circuit(region).send("ObjectIncludeInSearch", { AgentData: this.ad(), ObjectData: localIds.map((ObjectLocalID) => ({ ObjectLocalID, IncludeInSearch: !!on })) }, true);
  }

  // ---- what the Features tab changes -----------------------------------------------
  /** Add or change an extra parameter (bytes), or remove it (null). */
  setExtraParam(region, localId, type, bytes) {
    const data = bytes || new Uint8Array(0);
    this.circuit(region).send("ObjectExtraParams", {
      AgentData: this.ad(),
      ObjectData: [{ ObjectLocalID: localId, ParamType: type, ParamInUse: !!bytes, ParamSize: data.length, ParamData: data }],
    }, true);
  }

  /** A light ({ color: [r, g, b], intensity, radius, falloff }), or none (null). */
  setLight(region, localId, light) {
    this.setExtraParam(region, localId, EP_LIGHT, light ? encodeLight(light) : null);
  }

  /**
   * A flexible path ({ softness, gravity, drag, wind, tension, force }), or none
   * (null). The path itself becomes flexible too (or a straight line again), as
   * in the desktop viewer; `vp` is the prim's current volume params.
   */
  setFlexible(region, localId, flex, vp) {
    const path = flex ? PATH_FLEXIBLE : PATH_LINE;
    if (vp && (vp.pathCurve & 0xf0) !== path) this.setShape(region, localId, { ...vp, pathCurve: path });
    this.setExtraParam(region, localId, EP_FLEXIBLE, flex ? encodeFlexible(flex) : null);
  }

  // ---- what the Content tab shows -----------------------------------------------
  /** The object's contents (its task inventory) as items. */
  async contents(region, obj) {
    const text = await this.agent.transfers.requestTaskInventory(region, obj);
    return parseTaskInventory(text).filter((it) => it.type !== 8); // not the object's own folder line
  }

  removeContent(region, localId, itemId) {
    this.circuit(region).send("RemoveTaskInventory", { AgentData: this.ad(), InventoryData: { LocalID: localId, ItemID: itemId } }, true);
  }

  /**
   * Put an item of the account's inventory into a prim, as dropping it on the
   * Content tab does: scripts with RezScript (running), the rest with
   * UpdateTaskInventory. A no-copy item leaves the inventory.
   */
  addContent(region, localId, it, { running = true } = {}) {
    const inv = {
      ItemID: it.id, FolderID: it.parent || NULL_UUID, CreatorID: it.creator || NULL_UUID, OwnerID: it.owner || this.agent.agentId, GroupID: it.group || NULL_UUID,
      BaseMask: it.baseMask >>> 0, OwnerMask: it.ownerMask >>> 0, GroupMask: it.groupMask >>> 0, EveryoneMask: it.everyoneMask >>> 0, NextOwnerMask: it.nextOwnerMask >>> 0,
      GroupOwned: !!it.groupOwned, TransactionID: NULL_UUID, Type: it.type, InvType: it.invType, Flags: it.flags >>> 0, SaleType: it.saleType || 0, SalePrice: it.salePrice || 0,
      Name: stringToBytes(it.name), Description: stringToBytes(it.desc || ""), CreationDate: it.created || 0, CRC: 0,
    };
    if (it.type === 10 /* LSL text */) {
      this.circuit(region).send("RezScript", { AgentData: { ...this.ad(), GroupID: NULL_UUID }, UpdateBlock: { ObjectLocalID: localId, Enabled: !!running }, InventoryBlock: inv, NewScriptInfo: [] }, true);
    } else {
      this.circuit(region).send("UpdateTaskInventory", { AgentData: this.ad(), UpdateData: { LocalID: localId, Key: 0 }, InventoryData: inv }, true);
    }
  }

  /**
   * Change an item a prim already holds (as parseTaskInventory gives it), such as
   * its next owner's permissions: UpdateTaskInventory with the item as it is, as
   * the desktop viewer sends it from an item's properties in the Content tab.
   */
  updateContent(region, localId, it) {
    this.circuit(region).send("UpdateTaskInventory", {
      AgentData: this.ad(),
      UpdateData: { LocalID: localId, Key: 0 },
      InventoryData: {
        ItemID: it.itemId, FolderID: it.parent || NULL_UUID, CreatorID: it.creator || NULL_UUID, OwnerID: it.owner || this.agent.agentId, GroupID: it.group || NULL_UUID,
        BaseMask: it.baseMask >>> 0, OwnerMask: it.ownerMask >>> 0, GroupMask: it.groupMask >>> 0, EveryoneMask: it.everyoneMask >>> 0, NextOwnerMask: it.nextOwnerMask >>> 0,
        GroupOwned: false, TransactionID: NULL_UUID, Type: it.type, InvType: TASK_INV_TYPE[it.invType] ?? it.type, Flags: it.flags >>> 0, SaleType: 0, SalePrice: 0,
        Name: stringToBytes(it.name), Description: stringToBytes(it.desc || ""), CreationDate: it.created || 0, CRC: 0,
      },
    }, true);
  }

  /**
   * Save new source into a script inside a prim (UpdateScriptTask): resolves to
   * { compiled, errors }. `experience`: the experience it is compiled for (an id;
   * null for none). The grid takes a save without one as "no experience", so a
   * caller that rewrites a script passes the one it had (Experiences.ofScript).
   */
  async saveTaskScript(region, objectId, itemId, text, { running = true, mono = true, experience } = {}) {
    const cap = (region || this.agent.region)?.caps?.UpdateScriptTask;
    if (!cap) throw new Error("The region offers no UpdateScriptTask capability");
    const step1 = await this.agent.caps.llsd(cap, { item_id: LLSD.uuid(itemId), task_id: LLSD.uuid(objectId), is_script_running: running ? 1 : 0, target: mono ? "mono" : "lsl2", ...(experience !== undefined ? { experience: LLSD.uuid(experience || NULL_UUID) } : {}) });
    if (!step1?.uploader) throw new Error(step1?.message || "The grid refused the script save");
    const r = await this.agent.caps.request(step1.uploader, { body: new TextEncoder().encode(text), contentType: "application/octet-stream" });
    const res = parseAny(r.bytes);
    if (!r.ok || (res?.state && res.state !== "complete")) throw new Error(res?.message || res?.error || `Saving failed (HTTP ${r.status})`);
    return res || {};
  }

  /** Copy an item from the object to the inventory (into the folder for its type when folder is null). */
  copyContent(region, localId, itemId, folder = NULL_UUID) {
    this.circuit(region).send("MoveTaskInventory", { AgentData: { ...this.ad(), FolderID: folder || NULL_UUID }, InventoryData: { LocalID: localId, ItemID: itemId } }, true);
  }

  /** Land impact and the other costs of objects (GetObjectCost), by object id; {} where the grid has no such cap. */
  async costs(region, ids) {
    const cap = (region || this.agent.region)?.caps?.GetObjectCost;
    if (!cap || !ids.length) return {};
    const res = await this.agent.caps.llsd(cap, { object_ids: ids.map((id) => LLSD.uuid(id)) });
    const out = {};
    for (const id of ids) {
      const c = res?.[id];
      if (c) out[id] = { landImpact: Number(c.linked_set_resource_cost ?? c.resource_cost ?? 0), physics: Number(c.linked_set_physics_cost ?? c.physics_cost ?? 0), streaming: Number(c.streaming_cost ?? 0), simulation: Number(c.simulation_cost ?? 0) };
    }
    return out;
  }
}

/** A task inventory's inv_type names (llinventorytype.cpp) as numbers. */
export const TASK_INV_TYPE = { texture: 0, sound: 1, callcard: 2, landmark: 3, object: 6, notecard: 7, category: 8, root: 9, script: 10, snapshot: 15, attach: 17, wearable: 18, animation: 19, gesture: 20, mesh: 22, settings: 25, material: 26 };

/** ObjectPermissions fields (llpermissionsflags.h) and permission bits. */
export const PERM_FIELD = { BASE: 0x01, OWNER: 0x02, GROUP: 0x04, EVERYONE: 0x08, NEXT_OWNER: 0x10 };
export const PERM = { TRANSFER: 0x2000, MODIFY: 0x4000, COPY: 0x8000, MOVE: 0x80000 };
export const SALE_TYPES = [[1, "Original"], [2, "Copy"], [3, "Contents"]];
/** Click actions, in the desktop viewer's order (CLICK_ACTION_*). */
export const CLICK_ACTIONS = [[0, "Touch"], [1, "Sit on object"], [2, "Buy object"], [3, "Pay object"], [4, "Open"], [5, "Play parcel media"], [6, "Open parcel media"], [7, "Zoom"], [8, "None"]];
/** Object flags the build window shows (FLAGS_* of the object update). */
export const OBJ_FLAG = {
  PHYSICS: 1 << 0, MODIFY: 1 << 2, COPY: 1 << 3, YOU_OWNER: 1 << 5, SCRIPTED: 1 << 6, TOUCH: 1 << 7, MOVE: 1 << 8, MONEY: 1 << 9,
  PHANTOM: 1 << 10, EMPTY: 1 << 11, INCLUDE_IN_SEARCH: 1 << 15, TRANSFER: 1 << 17, GROUP_OWNED: 1 << 18, TEMPORARY: 1 << 29,
};
const PATH_LINE = 0x10, PATH_FLEXIBLE = 0x80;

/** LLLightParams: colour (alpha is the intensity), radius, cutoff, falloff. */
export function encodeLight({ color = [1, 1, 1], intensity = 1, radius = 10, falloff = 0.75, cutoff = 0 } = {}) {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  const u8 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  b.set([u8(color[0]), u8(color[1]), u8(color[2]), u8(intensity)]);
  dv.setFloat32(4, Math.max(0, Math.min(20, radius)), true);
  dv.setFloat32(8, cutoff, true);
  dv.setFloat32(12, Math.max(0.01, Math.min(2, falloff)), true);
  return b;
}

/** LLFlexibleObjectData: softness in the top bits of tension and drag, then gravity, wind and a force. */
export function encodeFlexible({ softness = 2, gravity = 0.3, drag = 2, wind = 0, tension = 1, force = [0, 0, 0] } = {}) {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  const byte = (v, max) => Math.max(0, Math.min(max, Math.floor(v * 10.01)));
  b[0] = byte(tension, 100) | ((softness & 2) << 6);
  b[1] = byte(drag, 100) | ((softness & 1) << 7);
  b[2] = byte(gravity + 10, 255);
  b[3] = byte(wind, 100);
  force.forEach((v, i) => dv.setFloat32(4 + i * 4, Number(v) || 0, true));
  return b;
}

export function decodeFlexible(b) {
  if (!b || b.length < 16) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return {
    softness: ((b[0] & 0x80) >> 6) | ((b[1] & 0x80) >> 7),
    tension: (b[0] & 0x7f) / 10, drag: (b[1] & 0x7f) / 10, gravity: b[2] / 10 - 10, wind: b[3] / 10,
    force: [dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)],
  };
}

/** Decode an ObjectProperties block (sent in reply to selecting). */
export function parseObjectProperties(d) {
  return {
    id: d.ObjectID,
    creator: d.CreatorID,
    owner: d.OwnerID,
    group: d.GroupID,
    lastOwner: d.LastOwnerID,
    created: Number(d.CreationDate / 1000000n),
    baseMask: d.BaseMask >>> 0,
    ownerMask: d.OwnerMask >>> 0,
    groupMask: d.GroupMask >>> 0,
    everyoneMask: d.EveryoneMask >>> 0,
    nextOwnerMask: d.NextOwnerMask >>> 0,
    saleType: d.SaleType,
    salePrice: d.SalePrice,
    name: bytesToString(d.Name),
    description: bytesToString(d.Description),
    touchName: bytesToString(d.TouchName),
    sitName: bytesToString(d.SitName),
    itemId: d.ItemID,
    category: d.Category,
  };
}
