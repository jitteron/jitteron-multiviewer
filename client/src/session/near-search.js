// Search in what is round the account, with the text that matched.
//
// Nearby objects, as Firestorm's Area Search: every object the simulators have
// sent us (link sets by their root; no attachments, trees or grass) is asked
// for its name, description and owner (RequestObjectPropertiesFamily, a few at
// a time), and the query is looked for in those and in the floating text.
//
// Nearby profiles: the profile of everyone nearby is fetched (a few at a time)
// and the query looked for in its texts: about, first life, web page,
// interests, groups, picks, classifieds and your own notes about them.
import { PCODE_PRIM, PCODE_AVATAR } from "../world/objects.js";
import { NULL_UUID } from "../net/uuid.js";

const BATCH = 40; // property requests a tick
const TICK_MS = 500;
const RETRY_MS = 8000;
const PROFILE_AGE_MS = 5 * 60_000;
const PROFILES_AT_ONCE = 3;

/**
 * The text round a match, on one line: { before, match, after }, with "…"
 * where it was cut. null when `query` is not in `text`. An empty query gives
 * the start of the text.
 */
export function excerpt(text, query, pad = 40) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const q = String(query ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  if (!q) return { before: "", match: "", after: flat.length > pad * 2 ? `${flat.slice(0, pad * 2).trimEnd()}…` : flat };
  const at = flat.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return null;
  const from = Math.max(0, at - pad), to = Math.min(flat.length, at + q.length + pad);
  return {
    before: (from > 0 ? "…" : "") + flat.slice(from, at),
    match: flat.slice(at, at + q.length),
    after: flat.slice(at + q.length, to) + (to < flat.length ? "…" : ""),
  };
}

/**
 * The first of `fields` ([[label, text], …]) that holds the query, with its
 * excerpt: { label, before, match, after }. null when none does.
 */
export function firstMatch(fields, query) {
  for (const [label, text] of fields) {
    const e = text ? excerpt(text, query) : null;
    if (e) return { label, ...e };
  }
  return null;
}

/** A profile's texts as search fields. */
export function profileFields(name, p = {}) {
  const pr = p.properties || {}, i = p.interests || {};
  return [
    ["Name", name],
    ["About", pr.about],
    ["1st Life", pr.flAbout],
    ["Web", pr.url],
    ["Interests", [...(i.wantTo || []), i.wantToText, ...(i.skills || []), i.skillsText].filter(Boolean).join(", ")],
    ["Languages", i.languages],
    ...(p.groups || []).map((g) => ["Group", [g.name, g.title].filter(Boolean).join(" · ")]),
    ...(p.picks || []).map((x) => ["Pick", x.name]),
    ...(p.classifieds || []).map((x) => ["Classified", x.name]),
    ["My notes", p.notes],
  ];
}

export class NearSearch {
  constructor(agent) {
    this.agent = agent;
    this.props = new Map(); // object uuid -> { name, description, owner, group, salePrice, saleType }
    this.asked = new Map(); // object uuid -> [when, times]
    this.profiles = new Map(); // avatar id -> { data, at }
    this.watch = null; // the search being shown
    agent.on("object-family", (p) => {
      this.props.set(p.id, p);
      if (p.owner && p.owner !== NULL_UUID) agent.requestNames?.([p.owner]);
      this.watch?.changed();
    });
    agent.on("names", () => this.watch?.changed());
  }

  /** The offset of a region from the one the account is in, in metres. */
  offset(r) {
    const home = this.agent.region;
    return home ? [r.originX - home.originX, r.originY - home.originY] : [0, 0];
  }

  /** Link sets and single prims we know of, nearest first: [{ obj, region, pos, d }] (pos in the account's region). */
  objectsAround() {
    const a = this.agent, me = a.position || [128, 128, 25];
    const out = [];
    for (const r of a.regions?.values?.() || []) {
      const [dx, dy] = this.offset(r);
      for (const o of r.objects.values()) {
        if (o.pcode !== PCODE_PRIM || o.parentId || !o.fullId || !o.position) continue;
        const pos = [o.position[0] + dx, o.position[1] + dy, o.position[2]];
        out.push({ obj: o, region: r, pos, d: Math.hypot(pos[0] - me[0], pos[1] - me[1], pos[2] - me[2]) });
      }
    }
    return out.sort((x, y) => x.d - y.d);
  }

  /** Everyone nearby, nearest first: [{ id, d }]. */
  peopleAround() {
    const a = this.agent, me = a.position || [128, 128, 25];
    const seen = new Map();
    for (const r of a.regions?.values?.() || []) {
      const [dx, dy] = this.offset(r);
      for (const c of r.coarse || []) {
        if (!c.id || c.id === a.agentId) continue;
        seen.set(c.id, { id: c.id, d: Math.hypot(c.x + dx - me[0], c.y + dy - me[1]) });
      }
      for (const o of r.objects.values()) {
        if (o.pcode !== PCODE_AVATAR || o.fullId === a.agentId || o.parentId || !o.position) continue;
        seen.set(o.fullId, { id: o.fullId, d: Math.hypot(o.position[0] + dx - me[0], o.position[1] + dy - me[1], o.position[2] - me[2]) });
      }
    }
    return [...seen.values()].sort((x, y) => x.d - y.d);
  }

  /** One object as a result row, if it matches. */
  objectRow(e, query) {
    const p = this.props.get(e.obj.fullId);
    // an owner whose name is hidden (RLV @shownames) is not searched or shown
    const owner = p?.owner && p.owner !== NULL_UUID && !this.agent.rlv?.hideNames?.(p.owner) ? this.agent.nameOf(p.owner) : "";
    const fields = [["Name", p?.name], ["Description", p?.description], ["Floating text", e.obj.text], ["Owner", owner]];
    const m = query ? firstMatch(fields, query) : null;
    if (query ? !m : !p) return null; // without a query: everything whose details have come
    return {
      kind: "object", id: e.obj.fullId, localId: e.obj.localId, region: e.region, pos: e.pos, distance: e.d,
      name: p?.name || "(name not received)", description: p?.description || "", text: e.obj.text || "",
      owner: p?.owner || null, ownerName: owner, salePrice: p?.salePrice || 0, saleType: p?.saleType || 0,
      // a match in the name shows in the name itself; without one, the description says what the object is
      snip: m && m.label !== "Name" ? m : !query && p?.description ? { label: "", ...excerpt(p.description, "") } : null,
    };
  }

  /**
   * Search the objects round the account. `onUpdate(rows, done, progress)`
   * runs as their details come in; returns a function that ends the search.
   */
  objects(query, onUpdate) {
    const q = String(query || "").trim();
    let timer = null, dirty = true, over = false, done = false, idle = 0;
    const run = () => {
      if (over) return;
      // when everything has answered: only for news (a name), and now and then for objects that came into view
      if (done && !dirty && ++idle % 6) return;
      const all = this.objectsAround();
      const now = Date.now();
      let sent = 0, waiting = 0;
      for (const e of all) {
        const id = e.obj.fullId;
        if (this.props.has(id)) continue;
        const [when, times] = this.asked.get(id) || [0, 0];
        if (times >= 3) continue; // it never answered
        waiting++;
        if (sent >= BATCH || now - when < RETRY_MS) continue;
        try {
          this.agent.requestObjectProperties(e.region, e.obj, { quiet: true });
        } catch {
          continue; // that region has gone
        }
        this.asked.set(id, [now, times + 1]);
        sent++;
      }
      if (dirty || !waiting) {
        dirty = false;
        const rows = [];
        for (const e of all) {
          const row = this.objectRow(e, q);
          if (row) rows.push(row);
        }
        onUpdate(rows, !waiting, { known: all.length - waiting, total: all.length });
      }
      done = !waiting;
    };
    this.watch = { changed: () => (dirty = true) };
    const watch = this.watch;
    timer = setInterval(run, TICK_MS);
    run();
    return () => {
      over = true;
      clearInterval(timer);
      if (this.watch === watch) this.watch = null;
    };
  }

  /** Someone's whole profile, from the last few minutes or fetched now. Never rejects. */
  profile(id) {
    const have = this.profiles.get(id);
    if (have && Date.now() - have.at < PROFILE_AGE_MS) return Promise.resolve(have.data);
    return new Promise((resolve) => {
      let last = { id }, settle = null, cancel = null;
      const finish = () => {
        clearTimeout(settle);
        clearTimeout(guard);
        cancel?.();
        if (last.properties) this.profiles.set(id, { data: last, at: Date.now() });
        resolve(last);
      };
      const guard = setTimeout(finish, 7000); // another window asking for the same profile takes over its answers
      try {
        cancel = this.agent.directory.profile(id, (p) => {
          last = p;
          if (p.done) return finish();
          // the parts come close together: a moment after the main one, take what has come
          if (p.properties) {
            clearTimeout(settle);
            settle = setTimeout(finish, 1500);
          }
        }, 6000);
      } catch {
        finish(); // not connected
      }
    });
  }

  /**
   * Search the profiles of the people nearby. `onUpdate(rows, done, progress)`
   * runs as profiles come in; returns a function that ends the search.
   */
  people(query, onUpdate) {
    const q = String(query || "").trim();
    const a = this.agent;
    const all = this.peopleAround();
    a.requestNames?.(all.map((p) => p.id));
    const loaded = new Map(); // id -> profile
    let over = false, next = 0, running = 0;
    const emit = () => {
      if (over) return;
      const rows = [];
      for (const p of all) {
        const data = loaded.get(p.id);
        if (!data) continue;
        const name = a.nameOf(p.id);
        const m = q ? firstMatch(profileFields(name, data), q) : null;
        if (q && !m) continue;
        rows.push({
          kind: "person", id: p.id, name, distance: p.d,
          snip: m && m.label !== "Name" ? m : !q && data.properties?.about ? { label: "", ...excerpt(data.properties.about, "") } : null,
        });
      }
      onUpdate(rows, loaded.size >= all.length, { known: loaded.size, total: all.length });
    };
    const pump = () => {
      while (!over && running < PROFILES_AT_ONCE && next < all.length) {
        const id = all[next++].id;
        running++;
        this.profile(id).then((data) => {
          running--;
          loaded.set(id, data);
          emit();
          pump();
        });
      }
    };
    this.watch = { changed: () => loaded.size >= all.length && emit() }; // names that came later
    const watch = this.watch;
    emit();
    pump();
    return () => {
      over = true;
      if (this.watch === watch) this.watch = null;
    };
  }
}
