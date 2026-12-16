// What an avatar wears: its attachments as the simulator sends them, with the
// names asked for by selecting them (as Inspect does), and the known systems
// they point to (RLV, Mama Allpa, combat meters…). The simulator never sends
// other people's HUDs, so a system that is only a HUD can't be seen: what shows
// is its worn part (a relay, a collar, a belly, a meter's floating text).
import { PCODE_AVATAR, attachmentPointFromState } from "../world/objects.js";
import { ATTACH_POINT_NAMES } from "./asset-text.js";

/** Known systems: [label, what it is, pattern for an item's name, description or floating text]. */
const KNOWN_GEAR = [
  ["RLV", "Restrained Love: a relay, collar or restraint that can control the wearer's viewer", /\brlva?(?![a-z])|restrained ?(love|life)|\bopen ?collar\b|\breal ?restraint|\bnanite systems\b/i],
  ["Mama Allpa", "Pregnancy and family system", /\bmama[\s_-]*allpa/i],
  ["Zooby", "Pregnancy and baby system", /\bzooby/i],
  ["Tiny Miracles", "Pregnancy and family system", /\btiny miracles\b/i],
  ["Bloodlines", "Vampire and lycan game", /\bbloodlines\b/i],
  ["Progeny", "Vampire game", /\bprogeny\b/i],
  ["Gorean Meter", "Gorean role-play and combat meter", /\bgorean (combat )?meter\b|\bGM meter\b/i],
  ["CCS", "Community Combat System", /\bCCS\b|\bcommunity combat system\b/],
  ["Xcite!", "Adult system", /\bxcite\b/i],
  ["Lovense", "Adult toy control", /\blovense\b/i],
  ["MystiTool", "Multi-tool HUD", /\bmystitool\b/i],
  ["AO", "Animation overrider", /\bAO\b|\bZHAO\b|\b[Aa]nimation [Oo]verrider\b/],
];

export const isHud = (point) => point >= 31 && point <= 38;

/** The known systems these items point to: [{ label, about, items }] (`items`: the names that gave it away). */
export function detectGear(items) {
  const out = [];
  for (const [label, about, re] of KNOWN_GEAR) {
    const hits = items.filter((it) => [it.name, it.description, it.text].some((t) => t && re.test(t)));
    if (hits.length) out.push({ label, about, items: hits.map((it) => it.name || it.pointName) });
  }
  return out;
}

/** The avatar's object and region, or null when the simulator hasn't sent it (too far away). */
export function findAvatar(agent, id) {
  for (const region of agent.regions.values()) {
    const obj = region.getByUuid(id);
    if (obj?.pcode === PCODE_AVATAR) return { region, obj };
  }
  return null;
}

/**
 * The attachments of an avatar, by name; null when the avatar isn't in sight.
 * `name` is undefined until the simulator has told it.
 */
export function wornItems(agent, id) {
  const av = findAvatar(agent, id);
  if (!av) return null;
  const { region, obj } = av;
  const items = [];
  for (const localId of region.children.get(obj.localId) || []) {
    const o = region.objects.get(localId);
    if (!o || o.pcode === PCODE_AVATAR) continue;
    const point = attachmentPointFromState(o.state || 0);
    const prims = [o, ...[...(region.children.get(localId) || [])].map((k) => region.objects.get(k)).filter(Boolean)];
    const p = agent.builder.properties.get(o.fullId);
    const readable = !agent.rlv || agent.rlv.canSeeHoverText(o.fullId, isHud(point)); // RLV @showhovertext
    items.push({
      id: o.fullId, localId, region, point, hud: isHud(point), prims: prims.length,
      pointName: ATTACH_POINT_NAMES[point] || "Unknown point",
      name: p?.name, description: p?.description && p.description !== "(No Description)" ? p.description : "",
      text: readable ? prims.map((x) => x.text).filter(Boolean).join("\n") : "",
    });
  }
  return items.sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1) || (a.name || "").localeCompare(b.name || "") || a.point - b.point);
}

const SELECT_BATCH = 50;

/**
 * Follow what an avatar wears. `onUpdate(items)` runs at once and after every
 * change; names are asked for as attachments show up. `keep(region, localId)`:
 * true for a prim selected elsewhere, which must stay selected. Returns a stop function.
 */
export function watchWorn(agent, id, onUpdate, { keep = () => false, answerTimeout = 6000 } = {}) {
  const asked = new Set(); // object ids whose name was asked for
  const held = new Map(); // object id -> item selected until its name comes
  let timer = null, stopped = false;

  const letGo = (ids) => {
    const byRegion = new Map();
    for (const oid of ids) {
      const it = held.get(oid);
      if (!it) continue;
      held.delete(oid);
      if (keep(it.region, it.localId)) continue;
      if (!byRegion.has(it.region)) byRegion.set(it.region, []);
      byRegion.get(it.region).push(it.localId);
    }
    for (const [region, ids] of byRegion) if (region.circuit) agent.builder.deselect(region, ids);
  };
  const refresh = () => {
    timer = null;
    if (stopped) return;
    const items = wornItems(agent, id);
    const fresh = (items || []).filter((it) => it.name === undefined && !asked.has(it.id));
    for (let i = 0; i < fresh.length; i += SELECT_BATCH) {
      const batch = fresh.slice(i, i + SELECT_BATCH);
      for (const it of batch) {
        asked.add(it.id);
        held.set(it.id, it);
      }
      agent.builder.select(batch[0].region, batch.map((it) => it.localId));
      setTimeout(() => letGo(batch.map((it) => it.id)), answerTimeout);
    }
    onUpdate(items);
  };
  const soon = () => (timer ??= setTimeout(refresh, 150));
  const concerns = (region, o) => {
    if (o.fullId === id) return true;
    const parent = o.parentId && region.objects.get(o.parentId);
    return !!parent && (parent.fullId === id || region.objects.get(parent.parentId)?.fullId === id);
  };
  const offs = [
    agent.on("object-added", (r, o) => concerns(r, o) && soon()),
    agent.on("object-removed", (r, o) => concerns(r, o) && soon()),
    agent.on("object-properties-full", (p) => {
      if (!asked.has(p.id)) return;
      letGo([p.id]);
      soon();
    }),
  ];
  refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const off of offs) off();
    letGo([...held.keys()]);
  };
}
