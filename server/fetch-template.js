// Downloads the LLUDP message template and the system avatar files.
//
// Message template: (message number / block layout table)
// from the Firestorm viewer repository. The template is the protocol
// definition every viewer and simulator share; the client parses it at
// runtime so all ~400 messages are available without hand-written layouts.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = process.env.MESSAGE_TEMPLATE || path.join(here, "data", "message_template.msg");
const REF = process.env.FIRESTORM_REF || "master";
const SOURCES = [
  `https://raw.githubusercontent.com/FirestormViewer/phoenix-firestorm/${REF}/scripts/messages/message_template.msg`,
  `https://raw.githubusercontent.com/secondlife/viewer/main/scripts/messages/message_template.msg`,
];

export async function ensureTemplate({ force = false } = {}) {
  if (!force) {
    try {
      const st = await fs.stat(TEMPLATE_PATH);
      if (st.size > 10000) return TEMPLATE_PATH;
    } catch {}
  }
  let lastErr;
  for (const url of SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.includes("version 2.0") || !text.includes("UseCircuitCode")) throw new Error("not a message template");
      await fs.mkdir(path.dirname(TEMPLATE_PATH), { recursive: true });
      await fs.writeFile(TEMPLATE_PATH, text);
      console.log(`[template] downloaded ${url}`);
      return TEMPLATE_PATH;
    } catch (e) {
      lastErr = e;
      console.warn(`[template] ${url}: ${e.message}`);
    }
  }
  throw new Error(`Could not download message_template.msg: ${lastErr?.message}`);
}

// ---------------------------------------------------------------------------
// System avatar ("character") files: skeleton, base meshes and attachment points
// ---------------------------------------------------------------------------
export const CHARACTER_DIR = process.env.CHARACTER_DIR || path.join(here, "data", "character");
export const CHARACTER_FILES = [
  "avatar_skeleton.xml",
  "avatar_head.llm",
  "avatar_upper_body.llm",
  "avatar_lower_body.llm",
  "avatar_eye.llm",
  "avatar_eyelashes.llm",
  "avatar_hair.llm",
  "avatar_skirt.llm",
];
const CHARACTER_SOURCES = [
  `https://raw.githubusercontent.com/FirestormViewer/phoenix-firestorm/${REF}/indra/newview/character/`,
  "https://raw.githubusercontent.com/secondlife/viewer/main/indra/newview/character/",
];

async function download(name) {
  let lastErr;
  for (const base of CHARACTER_SOURCES) {
    try {
      const res = await fetch(base + name, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`${name}: ${lastErr?.message}`);
}

/** Pull the attachment point table (id, joint, position, rotation) out of avatar_lad.xml. */
export function extractAttachmentPoints(ladXml) {
  const points = {};
  for (const m of ladXml.matchAll(/<attachment_point\b([^>]*?)\/?>/g)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([a-z_]+)\s*=\s*"([^"]*)"/g)) attrs[a[1]] = a[2];
    if (!attrs.id) continue;
    const vec = (s) => (s || "0 0 0").trim().split(/\s+/).map(Number);
    points[attrs.id] = { name: attrs.name, joint: attrs.joint, position: vec(attrs.position), rotation: vec(attrs.rotation), hud: attrs.hud === "true" };
  }
  return points;
}

/**
 * Visual parameters from avatar_lad.xml, as compact JSON:
 *   { id, group, name, min, max, def, sex, kind: "morph"|"skeleton"|"driver"|"texture",
 *     mesh (morph: .llm file), bones (skeleton: [{name, scale, offset}]),
 *     driven (driver: [{id, min1, max1, max2, min2}]) }
 * Texture (colour/alpha/layer) params only matter for their position in the
 * transmitted order; the simulator's bakes already contain their effect.
 */
export function extractVisualParams(ladXml) {
  const params = [];
  let mesh = null;
  let cur = null;
  const attrsOf = (t) => {
    const a = {};
    for (const m of t.matchAll(/([a-z_0-9]+)\s*=\s*"([^"]*)"/g)) a[m[1]] = m[2];
    return a;
  };
  const num = (v, d) => (v === undefined || v === "" ? d : Number(v));
  const vec = (v) => (v ? v.trim().split(/\s+/).map(Number) : null);
  for (const m of ladXml.matchAll(/<(\/?)([a-z_]+)\b([^>]*?)(\/?)>/g)) {
    const [, close, tag, rest, self] = m;
    if (close) {
      if (tag === "mesh") mesh = null;
      if (tag === "param") cur = null;
      continue;
    }
    const a = attrsOf(rest);
    if (tag === "mesh") {
      mesh = a.lod === "0" || a.lod === undefined ? a.file_name : "__lod";
      if (self) mesh = null;
    } else if (tag === "param") {
      cur = {
        id: Number(a.id),
        group: num(a.group, 0),
        name: a.name,
        min: num(a.value_min, 0),
        max: num(a.value_max, 1),
        def: num(a.value_default, 0),
        sex: a.sex || "both",
        kind: "texture",
      };
      // slider metadata for shape parameters (appearance editor)
      if (a.wearable === "shape" && a.edit_group?.startsWith("shape_")) {
        cur.ui = { label: a.label || a.name, group: a.edit_group.slice(6), order: num(a.edit_group_order, 0), lo: a.label_min || "", hi: a.label_max || "" };
      }
      if (mesh && mesh !== "__lod") cur.mesh = mesh;
      params.push(cur);
      if (self) cur = null;
    } else if (!cur) {
      continue;
    } else if (tag === "param_morph") {
      cur.kind = cur.mesh ? "morph" : "texture";
    } else if (tag === "volume_morph") {
      // morphs of collision volumes (joints that mesh bodies are rigged to)
      cur.kind = "morph";
      (cur.volumes ??= []).push({ name: a.name, scale: vec(a.scale) || [0, 0, 0], pos: vec(a.pos) || [0, 0, 0] });
    } else if (tag === "param_skeleton") {
      cur.kind = "skeleton";
      cur.bones = [];
    } else if (tag === "bone" && cur.kind === "skeleton") {
      cur.bones.push({ name: a.name, scale: vec(a.scale) || [0, 0, 0], offset: vec(a.offset) });
    } else if (tag === "param_driver") {
      cur.kind = "driver";
      cur.driven = [];
    } else if (tag === "driven" && cur.kind === "driver") {
      const max1 = num(a.max1, cur.max);
      cur.driven.push({ id: Number(a.id), min1: num(a.min1, cur.min), max1, max2: num(a.max2, max1), min2: num(a.min2, max1) });
    }
  }
  return params.filter((p) => !(p.mesh === undefined && p.kind === "morph" && !p.volumes));
}

export async function ensureCharacter({ force = false } = {}) {
  await fs.mkdir(CHARACTER_DIR, { recursive: true });
  for (const name of CHARACTER_FILES) {
    const file = path.join(CHARACTER_DIR, name);
    if (!force) {
      try {
        if ((await fs.stat(file)).size > 0) continue;
      } catch {}
    }
    await fs.writeFile(file, await download(name));
    console.log(`[character] downloaded ${name}`);
  }
  const attachFile = path.join(CHARACTER_DIR, "attachment_points.json");
  let have = false;
  try {
    have = !force && (await fs.stat(attachFile)).size > 2;
  } catch {}
  const paramFile = path.join(CHARACTER_DIR, "visual_params.json");
  try {
    have = have && (await fs.stat(paramFile)).size > 2;
  } catch {
    have = false;
  }
  if (!have) {
    const lad = (await download("avatar_lad.xml")).toString("utf8");
    await fs.writeFile(attachFile, JSON.stringify(extractAttachmentPoints(lad)));
    await fs.writeFile(paramFile, JSON.stringify(extractVisualParams(lad)));
    console.log("[character] extracted attachment points and visual params");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const force = process.argv.includes("--force");
  Promise.all([ensureTemplate({ force }), ensureCharacter({ force })]).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
