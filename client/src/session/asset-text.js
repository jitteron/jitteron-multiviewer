// Text formats of Second Life assets, pure (no network, no DOM): attachment
// point names, the LL wearable asset text and the task inventory file.

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const lc = (s) => String(s || "").toLowerCase();

export const ATTACH_POINT_NAMES = {
  1: "Chest", 2: "Skull", 3: "Left Shoulder", 4: "Right Shoulder", 5: "Left Hand", 6: "Right Hand", 7: "Left Foot", 8: "Right Foot", 9: "Spine",
  10: "Pelvis", 11: "Mouth", 12: "Chin", 13: "Left Ear", 14: "Right Ear", 15: "Left Eyeball", 16: "Right Eyeball", 17: "Nose", 18: "R Upper Arm",
  19: "R Forearm", 20: "L Upper Arm", 21: "L Forearm", 22: "Right Hip", 23: "R Upper Leg", 24: "R Lower Leg", 25: "Left Hip", 26: "L Upper Leg",
  27: "L Lower Leg", 28: "Stomach", 29: "Left Pec", 30: "Right Pec", 31: "HUD Center 2", 32: "HUD Top Right", 33: "HUD Top", 34: "HUD Top Left",
  35: "HUD Center", 36: "HUD Bottom Left", 37: "HUD Bottom", 38: "HUD Bottom Right", 39: "Neck", 40: "Avatar Center", 41: "Left Ring Finger",
  42: "Right Ring Finger", 43: "Tail Base", 44: "Tail Tip", 45: "Left Wing", 46: "Right Wing", 47: "Jaw", 48: "Alt Left Ear", 49: "Alt Right Ear",
  50: "Alt Left Eye", 51: "Alt Right Eye", 52: "Tongue", 53: "Groin", 54: "Left Hind Foot", 55: "Right Hind Foot",
};

// ---------------------------------------------------------------------------
// LL wearable asset text ("LLWearable version 22")
// ---------------------------------------------------------------------------
/** Parse a wearable asset: { version, name, description, type, params: Map<id, value>, textures: Map<te, uuid> }. */
export function parseWearable(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const m = /^LLWearable version (\d+)/.exec(lines[0] || "");
  if (!m) throw new Error("Not a wearable asset");
  const w = { version: Number(m[1]), name: lines[1] ?? "", description: /^\s*permissions\b/.test(lines[2] ?? "") ? "" : (lines[2] ?? ""), type: -1, params: new Map(), textures: new Map() };
  let depth = 0;
  for (let i = 2; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "{") depth++;
    else if (t === "}") depth--;
    if (depth > 0) continue;
    let mm;
    if ((mm = /^type\s+(-?\d+)$/.exec(t))) w.type = Number(mm[1]);
    else if ((mm = /^parameters\s+(\d+)$/.exec(t))) {
      const n = Number(mm[1]);
      for (let k = 0; k < n && i + 1 < lines.length; k++) {
        const [id, v] = lines[++i].trim().split(/\s+/);
        w.params.set(Number(id), Number(v));
      }
    } else if ((mm = /^textures\s+(\d+)$/.exec(t))) {
      const n = Number(mm[1]);
      for (let k = 0; k < n && i + 1 < lines.length; k++) {
        const [te, id] = lines[++i].trim().split(/\s+/);
        w.textures.set(Number(te), lc(id));
      }
    }
  }
  return w;
}

/** A parameter's weight as the wearable text holds it: short, without a needless exponent. */
const weight = (v) => String(Math.round(v * 1000) / 1000);

/**
 * The text of a wearable asset, as the desktop viewer saves one: name,
 * description, the permissions block (the item's own permissions are what
 * counts; these are the viewer's for a new wearable), the wearable type and
 * its parameters and textures (Maps, written in id order).
 */
export function wearableText({ name, description = "", type, params = new Map(), textures = new Map() }) {
  const clean = (s) => String(s ?? "").replace(/[\r\n|]+/g, " ").trim();
  const byId = (m) => [...m].sort((a, b) => a[0] - b[0]);
  return [
    "LLWearable version 22", clean(name), clean(description), "\tpermissions 0", "\t{",
    "\t\tbase_mask\t7fffffff", "\t\towner_mask\t7fffffff", "\t\tgroup_mask\t00000000", "\t\teveryone_mask\t00000000", "\t\tnext_owner_mask\t7fffffff",
    `\t\tcreator_id\t${NULL_UUID}`, `\t\towner_id\t${NULL_UUID}`, `\t\tlast_owner_id\t${NULL_UUID}`, `\t\tgroup_id\t${NULL_UUID}`, "\t}",
    "\tsale_info\t0", "\t{", "\t\tsale_type\tnot", "\t\tsale_price\t10", "\t}",
    `type ${type}`, `parameters ${params.size}`, ...byId(params).map(([id, w]) => `${id} ${weight(w)}`),
    `textures ${textures.size}`, ...byId(textures).map(([te, id]) => `${te} ${lc(id)}`), "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Task inventory file (the "inv_item" text the simulator sends over Xfer)
// ---------------------------------------------------------------------------
export const ASSET_TYPE_BY_NAME = { texture: 0, sound: 1, callcard: 2, landmark: 3, clothing: 5, object: 6, notecard: 7, category: 8, lsltext: 10, lslbyte: 11, txtr_tga: 12, bodypart: 13, snd_wav: 17, img_tga: 18, jpeg: 19, animatn: 20, gesture: 21, simstate: 22, link: 24, link_f: 25, mesh: 49, settings: 56, material: 57 };

/** Parse a task inventory file into items: { itemId, assetId, type, invType, name, desc, creator, owner, baseMask, ownerMask, nextOwnerMask, ... }. */
export function parseTaskInventory(text) {
  const items = [];
  let cur = null;
  let inItem = false;
  let depth = 0;
  for (const raw of String(text).replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line === "{") {
      depth++;
      continue;
    }
    if (line === "}") {
      depth--;
      if (inItem && depth === 0) {
        items.push(cur);
        cur = null;
        inItem = false;
      }
      continue;
    }
    const m = /^(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, key, valRaw] = m;
    if (depth === 0) {
      if (key === "inv_item") {
        inItem = true;
        cur = { itemId: NULL_UUID, parent: NULL_UUID, assetId: NULL_UUID, type: -1, typeName: "", invType: "", name: "", desc: "", creator: NULL_UUID, owner: NULL_UUID, lastOwner: NULL_UUID, group: NULL_UUID, baseMask: 0, ownerMask: 0, groupMask: 0, everyoneMask: 0, nextOwnerMask: 0, flags: 0, created: 0 };
      }
      continue;
    }
    if (!inItem) continue;
    const val = valRaw.replace(/\|$/, "");
    const hex = (v) => parseInt(v, 16) >>> 0;
    switch (key) {
      case "item_id": cur.itemId = lc(val); break;
      case "parent_id": cur.parent = lc(val); break;
      case "asset_id": cur.assetId = lc(val); break;
      case "shadow_id": break; // encrypted asset id (no-mod items): never decoded
      case "type": cur.typeName = val; cur.type = ASSET_TYPE_BY_NAME[val] ?? -1; break;
      case "inv_type": cur.invType = val; break;
      case "name": cur.name = val; break;
      case "desc": cur.desc = val; break;
      case "creator_id": cur.creator = lc(val); break;
      case "owner_id": cur.owner = lc(val); break;
      case "last_owner_id": cur.lastOwner = lc(val); break;
      case "group_id": cur.group = lc(val); break;
      case "base_mask": cur.baseMask = hex(val); break;
      case "owner_mask": cur.ownerMask = hex(val); break;
      case "group_mask": cur.groupMask = hex(val); break;
      case "everyone_mask": cur.everyoneMask = hex(val); break;
      case "next_owner_mask": cur.nextOwnerMask = hex(val); break;
      case "flags": cur.flags = hex(val); break;
      case "creation_date": cur.created = Number(val) || 0; break;
      default: break;
    }
  }
  return items;
}
