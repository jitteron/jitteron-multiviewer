// Tattoos: the clothing layer that holds a texture for the head, the upper
// body and the lower body, and a tint. A new one is made as the desktop
// viewer's "New tattoo" + Save does (the wearable text uploaded as a clothing
// asset, an item made for it in Clothing); an existing one is read from its
// asset and saved back the way Edit Appearance saves (a new asset under the
// same item, and a new outfit link when it is worn, so the grid rebakes).
import { ASSET } from "./inventory.js";
import { parseWearable, wearableText } from "./asset-text.js";

export const WT_TATTOO = 14;
/** The tattoo's texture slots, by the body part they lie on. */
export const TATTOO_SLOTS = { head: 26, upper: 27, lower: 28 };
/** The tint: tattoo_red, tattoo_green, tattoo_blue (0..1). */
export const TATTOO_TINT = [1071, 1072, 1073];
/** What an empty slot holds (the default avatar texture, which bakes as nothing). */
export const NO_TEXTURE = "c228d1cf-4b5d-4ba8-84f4-899a0796aa97";
const INV_TYPE_WEARABLE = 18;
const PERM_ALL = 0x7fffffff;

export const isTattoo = (it) => !!it && it.type === ASSET.CLOTHING && (it.flags & 0xff) === WT_TATTOO;

/** What a parsed tattoo holds: { textures: { head, upper, lower } (null where empty), color: [r, g, b] }. */
export function tattooView(w) {
  const textures = {};
  for (const [slot, te] of Object.entries(TATTOO_SLOTS)) {
    const id = w.textures.get(te);
    textures[slot] = id && id !== NO_TEXTURE ? id : null;
  }
  return { textures, color: TATTOO_TINT.map((id) => w.params.get(id) ?? 1) };
}

/**
 * A tattoo's asset text. `textures`: { head, upper, lower } (an asset id, or
 * null for empty); `color`: [r, g, b]. With `base` (a parsed tattoo), what is
 * not given stays as it is there.
 */
export function tattooText({ name, description, textures = {}, color }, base = null) {
  const params = new Map(base?.params || []);
  const tex = new Map(base?.textures || []);
  TATTOO_TINT.forEach((id, i) => {
    if (color) params.set(id, Math.max(0, Math.min(1, Number(color[i]))));
    else if (!params.has(id)) params.set(id, 1);
  });
  for (const [slot, te] of Object.entries(TATTOO_SLOTS)) {
    if (textures[slot] !== undefined) tex.set(te, textures[slot] || NO_TEXTURE);
    else if (!tex.has(te)) tex.set(te, NO_TEXTURE);
  }
  return wearableText({ name: name ?? base?.name ?? "", description: description ?? base?.description ?? "", type: WT_TATTOO, params, textures: tex });
}

/** Upload a new tattoo and make its item in Clothing; resolves to the inventory item. */
export async function createTattoo(agent, { name, description = "", textures = {}, color }) {
  const inv = agent.inventory;
  if (!inv) throw new Error("the inventory is not ready");
  const text = tattooText({ name, description, textures, color });
  const { transactionId } = await agent.transfers.uploadAsset(agent.region, ASSET.CLOTHING, new TextEncoder().encode(text));
  const item = await inv.createItem({ folder: inv.folderOfType(ASSET.CLOTHING), type: ASSET.CLOTHING, invType: INV_TYPE_WEARABLE, wearableType: WT_TATTOO, name, description, nextOwnerMask: PERM_ALL, transactionId });
  // the grid's answer carries the type; until it does, the item is known as a tattoo here
  if (!isTattoo(item)) item.flags = ((item.flags || 0) & ~0xff) | WT_TATTOO;
  return item;
}

/** Read a tattoo item's asset: the parsed wearable. */
export async function readTattoo(agent, item) {
  const bytes = await agent.transfers.fetchItemAsset(item);
  const w = parseWearable(new TextDecoder().decode(bytes));
  if (w.type !== WT_TATTOO) throw new Error("its asset is not a tattoo");
  return w;
}

/**
 * Save changes into a tattoo item: `base` is what readTattoo gave, the rest
 * as tattooText takes. Resolves to the parsed tattoo as saved.
 */
export async function saveTattoo(agent, item, base, { name, description, textures, color }) {
  const text = tattooText({ name: name ?? item.name, description: description ?? item.desc ?? "", textures, color }, base);
  const { transactionId, assetId } = await agent.transfers.uploadAsset(agent.region, ASSET.CLOTHING, new TextEncoder().encode(text));
  await agent.inventory.updateItem(item, { name, description, transactionId, assetId });
  return parseWearable(text);
}
