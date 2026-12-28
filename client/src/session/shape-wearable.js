// A new shape (the body part that holds the shape sliders), made from
// parameter values: the "LLWearable version 22" text is uploaded as a body
// part asset and an inventory item is made for it in Body Parts, as the
// desktop viewer's "New shape" + Save does.
import { ASSET } from "./inventory.js";
import { SEX_PARAM } from "../avatar/shape.js";

const WT_SHAPE = 0;
const INV_TYPE_WEARABLE = 18;
const PERM_ALL = 0x7fffffff;
const NULL_UUID = "00000000-0000-0000-0000-000000000000";

/**
 * The parameters a shape holds: every shape slider, and the sex.
 * -> [{ id, name, label, group, order, lo, hi, sex, min, max, def }], by id.
 */
export function shapeParams(table) {
  const out = [];
  for (const [id, defs] of table.byId) {
    const d = defs.find((x) => x.ui);
    if (!d || defs[0].group !== 0) continue;
    out.push({ id, name: d.name, label: d.ui.label, group: d.ui.group, order: d.ui.order, lo: d.ui.lo, hi: d.ui.hi, sex: d.sex || "both", min: defs[0].min, max: defs[0].max, def: defs[0].def });
  }
  return out.sort((a, b) => a.id - b.id);
}

/** A weight as the wearable text holds it: short, without a needless exponent. */
const num = (v) => String(Math.round(v * 1000) / 1000);

/** The shape's asset text. `weights`: Map(param id -> weight in the parameter's own range). */
export function shapeWearableText(name, weights, description = "") {
  const clean = (s) => String(s).replace(/[\r\n|]+/g, " ").trim();
  const params = [...weights].sort((a, b) => a[0] - b[0]);
  return [
    "LLWearable version 22", clean(name), clean(description), "\tpermissions 0", "\t{",
    "\t\tbase_mask\t7fffffff", "\t\towner_mask\t7fffffff", "\t\tgroup_mask\t00000000", "\t\teveryone_mask\t00000000", "\t\tnext_owner_mask\t7fffffff",
    `\t\tcreator_id\t${NULL_UUID}`, `\t\towner_id\t${NULL_UUID}`, `\t\tlast_owner_id\t${NULL_UUID}`, `\t\tgroup_id\t${NULL_UUID}`, "\t}",
    "\tsale_info\t0", "\t{", "\t\tsale_type\tnot", "\t\tsale_price\t10", "\t}",
    `type ${WT_SHAPE}`, `parameters ${params.length}`, ...params.map(([id, w]) => `${id} ${num(w)}`), "textures 0", "",
  ].join("\n");
}

/**
 * Weights for a new shape. `base`: the transmitted appearance bytes to start
 * from (or null for the viewer's defaults); `values`: Map(param id -> 0..100,
 * as Edit Appearance shows a slider); `male`: true, false or undefined (as the base).
 */
export function shapeWeights(table, { base = null, values = new Map(), male } = {}) {
  const index = new Map(table.transmitted.map((id, i) => [id, i]));
  const w = new Map();
  const start = (p) => {
    const i = index.get(p.id);
    return base && i !== undefined && i < base.length ? (base[i] / 255) * (p.max - p.min) + p.min : p.def;
  };
  for (const p of shapeParams(table)) w.set(p.id, values.has(p.id) ? (values.get(p.id) / 100) * (p.max - p.min) + p.min : start(p));
  const sexDef = table.byId.get(SEX_PARAM)?.[0];
  if (sexDef) {
    const i = index.get(SEX_PARAM);
    const was = base && i !== undefined && i < base.length ? base[i] > 127 : sexDef.def > 0.5;
    w.set(SEX_PARAM, (male ?? was) ? sexDef.max : sexDef.min);
  }
  return w;
}

/** Upload the shape and make its item in Body Parts; resolves to the inventory item. */
export async function createShape(agent, { name, description = "", weights }) {
  const inv = agent.inventory;
  if (!inv) throw new Error("the inventory is not ready");
  const text = shapeWearableText(name, weights, description);
  const { transactionId } = await agent.transfers.uploadAsset(agent.region, ASSET.BODYPART, new TextEncoder().encode(text));
  return inv.createItem({ folder: inv.folderOfType(ASSET.BODYPART), type: ASSET.BODYPART, invType: INV_TYPE_WEARABLE, name, description, nextOwnerMask: PERM_ALL, transactionId });
}
