// Hide the classic ("system") avatar, for mesh bodies. Done the standard way,
// so every viewer and grid sees it: wear an alpha wearable that makes the whole
// classic body invisible (lower, upper, head, eyes and hair alpha textures set
// to IMG_INVISIBLE). The viewer keeps one such alpha in the Clothing folder,
// "Hide System Avatar", creating it the first time.
import { ASSET } from "./inventory.js";
import { IMG_INVISIBLE } from "../avatar/formats.js";
import { stringToBytes } from "../net/codec.js";

export const HIDE_ALPHA_NAME = "Hide System Avatar";
const WT_ALPHA = 13;
const INV_TYPE_WEARABLE = 18;
const ALPHA_SLOTS = [21, 22, 23, 24, 25]; // lower, upper, head, eyes, hair
const PERM_ALL = 0x7fffffff;
const NULL_UUID = "00000000-0000-0000-0000-000000000000";

/** The alpha wearable asset ("LLWearable version 22" text) that hides everything. */
export function fullAlphaWearable(name = HIDE_ALPHA_NAME) {
  return [
    "LLWearable version 22", name, "", "\tpermissions 0", "\t{",
    "\t\tbase_mask\t7fffffff", "\t\towner_mask\t7fffffff", "\t\tgroup_mask\t00000000", "\t\teveryone_mask\t00000000", "\t\tnext_owner_mask\t7fffffff",
    `\t\tcreator_id\t${NULL_UUID}`, `\t\towner_id\t${NULL_UUID}`, `\t\tlast_owner_id\t${NULL_UUID}`, `\t\tgroup_id\t${NULL_UUID}`, "\t}",
    "\tsale_info\t0", "\t{", "\t\tsale_type\tnot", "\t\tsale_price\t10", "\t}",
    `type ${WT_ALPHA}`, "parameters 0", `textures ${ALPHA_SLOTS.length}`, ...ALPHA_SLOTS.map((s) => `${s} ${IMG_INVISIBLE}`), "",
  ].join("\n");
}

/** True when our own appearance shows the classic body invisible (whatever alpha did it). */
export function systemAvatarHidden(agent) {
  const b = agent.appearances?.get(agent.agentId)?.bakes;
  return !!b && ["head", "upper", "lower"].every((k) => b[k] === IMG_INVISIBLE);
}

const isAlpha = (it) => it && it.type === ASSET.CLOTHING && (it.flags & 0xff) === WT_ALPHA;

function wornAlphas(inv) {
  return inv.cofLinksTo((l, t) => isAlpha(t)).map((l) => inv.items.get(l.assetId)).filter(Boolean);
}

/** The Clothing folder (or the inventory root). */
function clothingFolder(inv) {
  for (const f of inv.folders.values()) if (!f.library && f.type === ASSET.CLOTHING && f.parent === inv.root) return f.id;
  return inv.root;
}

async function findOrCreateHideAlpha(agent) {
  const inv = agent.inventory;
  const folder = clothingFolder(inv);
  await inv.fetch(folder, true);
  const trash = [...inv.folders.values()].find((f) => !f.library && f.type === 14)?.id;
  const existing = [...inv.items.values()].find((it) => isAlpha(it) && it.name === HIDE_ALPHA_NAME && !(trash && inv.isUnder(it.parent, trash)));
  if (existing) return existing;

  const { transactionId } = await agent.transfers.uploadAsset(agent.region, ASSET.CLOTHING, new TextEncoder().encode(fullAlphaWearable()));
  const created = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off?.();
      reject(new Error("the new alpha didn't arrive in the inventory"));
    }, 20000);
    const off = agent.on("inventory-item", (it) => {
      if (!isAlpha(it) || it.name !== HIDE_ALPHA_NAME) return;
      clearTimeout(timer);
      off();
      resolve(it);
    });
  });
  agent.region.circuit.send("CreateInventoryItem", {
    AgentData: { AgentID: agent.agentId, SessionID: agent.sessionId },
    InventoryBlock: {
      CallbackID: 0, FolderID: folder, TransactionID: transactionId, NextOwnerMask: PERM_ALL, Type: ASSET.CLOTHING, InvType: INV_TYPE_WEARABLE,
      WearableType: WT_ALPHA, Name: stringToBytes(HIDE_ALPHA_NAME), Description: stringToBytes("Hides the classic avatar under a mesh body"),
    },
  }, true);
  return created;
}

/**
 * Hide: wear "Hide System Avatar" (made if missing). Show: take off the worn
 * alphas that hide the whole body (ours, or e.g. a Library "Full Body Alpha"
 * worn from the Library).
 */
export async function setSystemAvatarHidden(agent, hide) {
  const inv = agent.inventory;
  await inv.ensureCof();
  if (hide) {
    const it = await findOrCreateHideAlpha(agent);
    await inv.wear([it], { replace: false });
    return;
  }
  const off = wornAlphas(inv).filter((it) => it.name === HIDE_ALPHA_NAME || /full body alpha/i.test(it.name));
  // other alphas may hide everything too; take off any we can't tell apart only if nothing matched by name
  await inv.takeOff(off.length ? off : wornAlphas(inv));
}
