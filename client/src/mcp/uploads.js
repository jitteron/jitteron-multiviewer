// Uploads through the MCP interface (docs/mcp.md §5, §6): an agent asks for a
// URL (upload_begin), PUTs a file's bytes to it, and the page turns them into
// an asset sent up through the NewFileAgentInventory capability, which charges
// the account the grid's upload fee.
//   texture: a picture scaled to power-of-two sides and encoded as JPEG 2000
//   mesh:    a glTF model encoded as a mesh asset (mesh.js); the grid quotes
//            its fee first, and the upload stops when that is over maxFee
//   animation: a BVH file made into an .anim, or an .anim checked (anim.js)
//   sound:   an audio file made into Ogg Vorbis, one channel at 44.1 kHz (sound.js)
//
// The URL is the relay's or the desktop app's (/mcp/upload/<route>/<id>);
// they pass the bytes here. Its id is random and good for one file within 30
// minutes: the URL is its own permission. Uploads are
// kept in the page while it is open.
import { LLSD, parseAny } from "../net/llsd.js";
import { uploadFee, sendWithFee } from "../session/upload-price.js";
import { imageToTexture, MAX_SIDE } from "./j2k.js";
import { gltfToMesh } from "./mesh.js";
import { toAnimation, HAND_POSES, MAX_PRIORITY, MAX_DURATION } from "./anim.js";
import { parseSkeleton } from "../avatar/formats.js";
import { toSound as audioToSound, MAX_SOUND_SECONDS } from "./sound.js";

export const UPLOAD_TTL = 30 * 60; // seconds
export const MAX_UPLOAD = 16 * 1024 * 1024;
export const MAX_WAITING = 20;
const PERM = { MOVE: 0x80000, MODIFY: 0x4000, COPY: 0x8000, TRANSFER: 0x2000 };
const FOLDER_TEXTURE = 0;
const FOLDER_SOUND = 1;
const FOLDER_OBJECT = 6;
const FOLDER_ANIMATION = 20;
export const UPLOAD_TYPES = ["texture", "mesh", "animation", "sound"];
/** Types with the grid's fixed upload fee, known before the file arrives. */
const FIXED_FEE = new Set(["texture", "animation", "sound"]);
export const DEFAULT_MAX_MESH_FEE = 50;
const MATERIAL_WOOD = 3; // the physics material the desktop viewer gives uploads
const PHYSICS_CONVEX_HULL = 2;

export class UploadError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const OPTIONS = {
  texture: ["maxSize", "lossless", "folder", "description"],
  mesh: ["scale", "zUp", "lod", "maxFee", "quote", "folder", "description"],
  animation: ["priority", "loop", "loopIn", "loopOut", "easeIn", "easeOut", "handPose", "scale", "reduce", "folder", "description"],
  sound: ["trim", "folder", "description"],
};

function animationOptions(o, out) {
  const n = (k, lo, hi, what) => {
    if (o[k] === undefined) return;
    const v = Number(o[k]);
    if (!(Number.isFinite(v) && v >= lo && v <= hi)) throw new UploadError(`options.${k} is ${what}.`);
    out[k] = v;
  };
  if (o.priority !== undefined) {
    const v = Number(o.priority);
    if (!(Number.isInteger(v) && v >= 0 && v <= MAX_PRIORITY)) throw new UploadError(`options.priority is a whole number 0..${MAX_PRIORITY} (higher wins over other animations; 4 is the most the desktop viewer's uploader allows).`);
    out.priority = v;
  }
  if (o.loop !== undefined) out.loop = !!o.loop;
  n("loopIn", 0, MAX_DURATION, "the second the loop starts at (0 or more)");
  n("loopOut", 0, MAX_DURATION, "the second the loop ends at");
  n("easeIn", 0, MAX_DURATION, "seconds of blending in (0 or more)");
  n("easeOut", 0, MAX_DURATION, "seconds of blending out (0 or more)");
  if (o.handPose !== undefined) {
    const raw = o.handPose;
    const i = typeof raw === "number" ? raw : HAND_POSES.indexOf(String(raw).toLowerCase().replace(/[_-]+/g, " ").trim());
    if (!(Number.isInteger(i) && i >= 0 && i < HAND_POSES.length)) throw new UploadError(`options.handPose is one of: ${HAND_POSES.join(", ")} (or its number 0..${HAND_POSES.length - 1}).`);
    out.handPose = i;
  }
  if (o.reduce !== undefined) out.reduce = !!o.reduce;
}

export function checkOptions(o = {}, type = "texture") {
  if (!UPLOAD_TYPES.includes(type)) throw new UploadError(`type is ${UPLOAD_TYPES.join(" or ")}.`);
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new UploadError("options is an object.");
  const out = {};
  for (const k of Object.keys(o)) if (!OPTIONS[type].includes(k)) throw new UploadError(`Unknown option "${k}" for ${type === "animation" ? "an" : "a"} ${type}: ${OPTIONS[type].join(", ")}.`);
  if (type === "animation") {
    animationOptions(o, out);
    if (o.scale !== undefined) {
      const n = Number(o.scale);
      if (!(n > 0 && n <= 100)) throw new UploadError("options.scale is the metres in one BVH unit (above 0; BVH is read as inches, 0.0254).");
      out.scale = n;
    }
  }
  if (type === "sound" && o.trim !== undefined) out.trim = !!o.trim;
  if (type === "mesh") {
    if (o.scale !== undefined) {
      const n = Number(o.scale);
      if (!(n > 0 && n <= 1000)) throw new UploadError("options.scale is a number above 0 (the model's units times this are metres).");
      out.scale = n;
    }
    if (o.zUp !== undefined) out.zUp = !!o.zUp;
    if (o.lod !== undefined) {
      if (!["auto", "same"].includes(o.lod)) throw new UploadError('options.lod is "auto" (simpler lower LODs) or "same" (the full model at every distance).');
      out.lod = o.lod;
    }
    if (o.maxFee !== undefined) {
      const n = Number(o.maxFee);
      if (!(n >= 0)) throw new UploadError("options.maxFee is the most L$ the upload may cost.");
      out.maxFee = n;
    }
    if (o.quote !== undefined) out.quote = !!o.quote;
  }
  if (o.maxSize !== undefined) {
    const n = Number(o.maxSize);
    if (!(n >= 4 && n <= MAX_SIDE)) throw new UploadError(`options.maxSize is 4..${MAX_SIDE} (pixels on the longer side; a power of two).`);
    out.maxSize = n;
  }
  if (o.lossless !== undefined) out.lossless = !!o.lossless;
  if (o.folder !== undefined) out.folder = String(o.folder).slice(0, 200);
  if (o.description !== undefined) out.description = String(o.description).slice(0, 127);
  return out;
}

export class Uploads {
  /**
   * @param base       () => the URL uploads are sent to, up to the id ("…/mcp/upload/<route>")
   * @param toTexture  picture bytes -> { bytes, width, height, original, alpha } (j2k.js; tests replace it)
   * @param toMesh     glTF bytes -> { asset, scale, faces, lods } (mesh.js)
   * @param skeleton   () => the avatar skeleton ({ bones, aliases }) or null: the joints an animation may name
   * @param toSound    audio bytes -> { bytes (Ogg Vorbis), duration, converted, original } (sound.js; tests replace it)
   */
  constructor({ base, toTexture = imageToTexture, toMesh = gltfToMesh, skeleton = loadSkeleton, toSound = audioToSound } = {}) {
    this.toSound = toSound;
    this.base = base;
    this.toTexture = toTexture;
    this.toMesh = toMesh;
    this.skeleton = skeleton;
    this.list_ = new Map(); // id -> upload
  }

  /** This account's fee for an upload of `type` (its login benefits, else the region's flat price), or null. */
  price(session, type = "texture", size = null) {
    return session.agent ? uploadFee(session.agent, type, size) : Promise.resolve(null);
  }

  sweep() {
    const now = Date.now();
    for (const [id, u] of this.list_) {
      if (u.state === "waiting" && now - u.created > UPLOAD_TTL * 1000) u.state = "lapsed";
      if (now - u.created > 6 * 3600 * 1000) this.list_.delete(id);
    }
  }

  async begin(session, name, options, type = "texture") {
    this.sweep();
    const opts = checkOptions(options, type);
    const waiting = [...this.list_.values()].filter((u) => u.state === "waiting").length;
    if (waiting >= MAX_WAITING) throw new UploadError(`There are ${MAX_WAITING} uploads waiting for their file already. Send those, or wait for them to lapse (30 minutes).`);
    const nm = String(name || "").trim().slice(0, 63) || { mesh: "Mesh", animation: "Animation", sound: "Sound" }[type] || "Texture";
    const id = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    // a mesh's fee depends on the model: the grid quotes it when the file arrives
    const price = FIXED_FEE.has(type) ? await this.price(session, type).catch(() => null) : null;
    const u = { id, type, session, name: nm, options: opts, state: "waiting", created: Date.now(), price };
    this.list_.set(id, u);
    return { id, type, name: nm, url: `${this.base()}/${id}`, expiresIn: UPLOAD_TTL, maxBytes: MAX_UPLOAD, price };
  }

  view(u) {
    return {
      uploadId: u.id,
      type: u.type,
      account: u.session.agent?.fullName || u.session.account.username,
      name: u.name,
      state: u.state,
      ...(u.bytes ? { bytes: u.bytes } : {}),
      ...(u.error ? { error: u.error } : {}),
      ...(u.result ? { result: u.result } : {}),
    };
  }

  status(id) {
    this.sweep();
    const u = this.list_.get(String(id));
    return u ? this.view(u) : null;
  }

  list() {
    this.sweep();
    return [...this.list_.values()].sort((a, b) => b.created - a.created).slice(0, 30).map((u) => this.view(u));
  }

  /** The bytes arrived for an upload: make them a texture. Returns its view; throws UploadError for the HTTP reply. */
  async receive(id, data) {
    this.sweep();
    const u = this.list_.get(String(id));
    if (!u || u.state === "lapsed") throw new UploadError("This upload URL is not valid or has lapsed (they last 30 minutes): ask for a new one with upload_begin.", 403);
    if (u.state !== "waiting" && u.state !== "failed") throw new UploadError("This upload was sent already. Ask for a new URL with upload_begin to send another file.", 409);
    u.state = "working";
    u.bytes = data.length;
    delete u.error;
    try {
      u.result = await this.process(u, data);
      u.state = "done";
    } catch (e) {
      u.state = "failed";
      u.error = e.message;
    }
    return this.view(u);
  }

  async process(u, data) {
    if (!data?.length) throw new Error("The upload was empty.");
    if (data.length > MAX_UPLOAD) throw new Error(`The file is ${data.length} bytes; the most is ${MAX_UPLOAD}.`);
    const s = u.session;
    const a = s.agent;
    if (!s.online || !a) throw new Error(`${s.account.username} is not logged in any more.`);
    if (u.type === "mesh") return this.processMesh(u, data);
    if (u.type === "animation") {
      const price = (await this.price(s, "animation").catch(() => null)) ?? u.price ?? 0;
      return this.processAnimation(u, data, price);
    }
    if (u.type === "sound") {
      const price = (await this.price(s, "sound").catch(() => null)) ?? u.price ?? 0;
      return this.processSound(u, data, price);
    }
    const tex = await this.toTexture(data, { maxSize: u.options.maxSize || 1024, lossless: u.options.lossless });
    const size = { width: tex.width, height: tex.height };
    const quoted = (await this.price(s, "texture", size).catch(() => null)) ?? u.price ?? 0;
    if (quoted > 0 && s.balance !== null && s.balance < quoted) throw new Error(`The upload costs L$${quoted} and ${a.fullName} has L$${s.balance}.`);
    const folder = await this.folderFor(a.inventory, u.options.folder);
    s.system(`AI agent: uploading texture "${u.name}" (${tex.width}×${tex.height}${quoted ? `, L$${quoted}` : ""})`);
    const { res, fee: price } = await sendWithFee(a, "texture", size, (fee) => a.transfers.upload("NewFileAgentInventory", {
      folder_id: LLSD.uuid(folder),
      asset_type: "texture",
      inventory_type: "texture",
      name: u.name,
      description: u.options.description || "Uploaded by an AI agent (Jitteron Multiviewer)",
      everyone_mask: LLSD.int(0),
      group_mask: LLSD.int(0),
      next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
      expected_upload_cost: LLSD.int(fee),
    }, tex.bytes), { first: quoted, balance: s.balance });
    if (!res.new_asset) throw new Error("The grid did not return the new texture's id.");
    a.requestBalance?.();
    if (res.new_inventory_item) a.inventory?.fetchItems?.([String(res.new_inventory_item)]).catch(() => {});
    return {
      assetId: String(res.new_asset),
      ...(res.new_inventory_item ? { itemId: String(res.new_inventory_item) } : {}),
      width: tex.width,
      height: tex.height,
      original: tex.original,
      alpha: tex.alpha,
      j2cBytes: tex.bytes.length,
      fee: `L$${price}`,
      use: `Put it on a prim with object_texture {"object": "…", "texture": "${String(res.new_asset)}"}.`,
    };
  }

  /**
   * A glTF model as a mesh: encoded, its fee asked of the grid (the first
   * request carries the whole model), then sent to the uploader URL it gives.
   */
  async processMesh(u, data) {
    const s = u.session;
    const a = s.agent;
    const o = u.options;
    const cap = a.region?.caps?.NewFileAgentInventory;
    if (!cap) throw new Error("This region does not take uploads (no NewFileAgentInventory capability).");
    const model = this.toMesh(data, { zUp: o.zUp, scale: o.scale ?? 1, lod: o.lod ?? "auto" });
    const folder = await this.folderFor(a.inventory, o.folder, FOLDER_OBJECT);
    const textures = await this.folderFor(a.inventory, null, FOLDER_TEXTURE);
    const vec = (v) => v.map((x) => LLSD.real(x));
    const resources = {
      mesh_list: [model.asset],
      texture_list: [],
      instance_list: [{
        mesh: 0,
        mesh_name: u.name,
        face_list: model.faces.map((f) => ({ diffuse_color: vec(f.color), fullbright: false })),
        position: vec([0, 0, 0]),
        rotation: vec([0, 0, 0, 1]),
        scale: vec(model.scale),
        material: MATERIAL_WOOD,
        physics_shape_type: PHYSICS_CONVEX_HULL,
      }],
      metric: "MUT_Unspecified",
    };
    const quote = await a.caps.llsd(cap, {
      folder_id: LLSD.uuid(folder),
      texture_folder_id: LLSD.uuid(textures),
      asset_type: "mesh",
      inventory_type: "object",
      name: u.name,
      description: o.description || "Uploaded by an AI agent (Jitteron Multiviewer)",
      everyone_mask: LLSD.int(0),
      group_mask: LLSD.int(0),
      next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
      asset_resources: resources,
    });
    if (quote?.state !== "upload" || !quote.uploader) throw new Error(`The grid refused the mesh: ${gridError(quote)}`);
    const fee = Number(quote.upload_price) || 0;
    const costs = {};
    for (const [k, v] of Object.entries(quote.data || {})) if (typeof v === "number") costs[k] = +v.toFixed(3);
    const weights = ["resource_cost", "model_streaming_cost", "physics_cost", "simulation_cost"].map((k) => costs[k]).filter((v) => v > 0);
    const about = {
      fee: `L$${fee}`,
      ...(weights.length ? { landImpact: Math.max(1, Math.round(Math.max(...weights))) } : {}),
      size: model.scale.map((v) => +v.toFixed(3)),
      faces: model.faces,
      triangles: model.lods,
      ...(Object.keys(costs).length ? { costs } : {}),
    };
    if (o.quote) return { quote: true, ...about, next: "Nothing was uploaded or charged. Upload again without options.quote to make it." };
    const maxFee = o.maxFee ?? DEFAULT_MAX_MESH_FEE;
    if (fee > maxFee) throw new Error(`The upload costs L$${fee}, more than options.maxFee (L$${maxFee}). Nothing was charged. Ask the user, then upload again with a higher maxFee.`);
    if (fee > 0 && s.balance !== null && s.balance < fee) throw new Error(`The upload costs L$${fee} and ${a.fullName} has L$${s.balance}.`);
    s.system(`AI agent: uploading mesh "${u.name}" (${model.lods.high_lod} triangles, ${model.faces.length} face${model.faces.length === 1 ? "" : "s"}${fee ? `, L$${fee}` : ""})`);
    const r = await a.caps.request(quote.uploader, { body: resources });
    const res = (r?.bytes && parseAny(r.bytes)) || {};
    if (!r?.ok || res.state !== "complete") throw new Error(`The mesh upload failed: ${gridError(res, r?.status)}`);
    a.requestBalance?.();
    const item = res.new_inventory_item ? String(res.new_inventory_item) : null;
    if (item) a.inventory?.fetchItems?.([item]).catch(() => {});
    return {
      ...(res.new_asset ? { assetId: String(res.new_asset) } : {}),
      ...(item ? { itemId: item } : {}),
      ...about,
      use: item
        ? `Rez it with inventory_rez {"item": "${item}"}.${model.faces.some((f) => f.textured) ? " Its textures were not uploaded with it: upload them and put them on its faces with object_texture." : ""}`
        : "It is in the account's Objects folder: inventory_list finds it.",
    };
  }

  /**
   * A BVH file made into an .anim, or an .anim checked (and its settings
   * changed when options give them), then sent like a texture: the grid's
   * fixed upload fee, into Animations.
   */
  async processAnimation(u, data, price) {
    const s = u.session;
    const a = s.agent;
    const skeleton = await Promise.resolve(this.skeleton?.()).catch(() => null);
    const anim = toAnimation(data, u.options, skeleton);
    if (price > 0 && s.balance !== null && s.balance < price) throw new Error(`The upload costs L$${price} and ${a.fullName} has L$${s.balance}.`);
    const folder = await this.folderFor(a.inventory, u.options.folder, FOLDER_ANIMATION);
    const joints = anim.joints.length;
    s.system(`AI agent: uploading animation "${u.name}" (${anim.format === "bvh" ? "BVH, " : ""}${anim.duration} s, ${joints} joint${joints === 1 ? "" : "s"}${price ? `, L$${price}` : ""})`);
    const sent = await sendWithFee(a, "animation", null, (fee) => a.transfers.upload("NewFileAgentInventory", {
      folder_id: LLSD.uuid(folder),
      asset_type: "animatn",
      inventory_type: "animation",
      name: u.name,
      description: u.options.description || "Uploaded by an AI agent (Jitteron Multiviewer)",
      everyone_mask: LLSD.int(0),
      group_mask: LLSD.int(0),
      next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
      expected_upload_cost: LLSD.int(fee),
    }, anim.anim), { first: price, balance: s.balance });
    const res = sent.res;
    price = sent.fee;
    if (!res.new_asset) throw new Error("The grid did not return the new animation's id.");
    a.requestBalance?.();
    const item = res.new_inventory_item ? String(res.new_inventory_item) : null;
    if (item) a.inventory?.fetchItems?.([item]).catch(() => {});
    const { anim: bytes, ...about } = anim;
    return {
      assetId: String(res.new_asset),
      ...(item ? { itemId: item } : {}),
      ...about,
      animBytes: bytes.length,
      fee: `L$${price}`,
      use: `It is in the account's Animations folder. To play it, put it in a prim with object_content_add${item ? ` {"item": "${item}"}` : ""} and a script (object_script) that asks permission and starts it: llRequestPermissions(avatar, PERMISSION_TRIGGER_ANIMATION), then llStartAnimation("${u.name}") — for example when someone sits on the prim.`,
    };
  }

  /**
   * An audio file as a sound: made into Ogg Vorbis with one channel at
   * 44.1 kHz (or sent as it is when it is that already), then sent like a
   * texture: the grid's fixed upload fee, into Sounds.
   */
  async processSound(u, data, price) {
    const s = u.session;
    const a = s.agent;
    const snd = await this.toSound(data, { trim: u.options.trim });
    if (price > 0 && s.balance !== null && s.balance < price) throw new Error(`The upload costs L$${price} and ${a.fullName} has L$${s.balance}.`);
    const folder = await this.folderFor(a.inventory, u.options.folder, FOLDER_SOUND);
    s.system(`AI agent: uploading sound "${u.name}" (${snd.duration} s${price ? `, L$${price}` : ""})`);
    const sent = await sendWithFee(a, "sound", null, (fee) => a.transfers.upload("NewFileAgentInventory", {
      folder_id: LLSD.uuid(folder),
      asset_type: "sound",
      inventory_type: "sound",
      name: u.name,
      description: u.options.description || "Uploaded by an AI agent (Jitteron Multiviewer)",
      everyone_mask: LLSD.int(0),
      group_mask: LLSD.int(0),
      next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
      expected_upload_cost: LLSD.int(fee),
    }, snd.bytes), { first: price, balance: s.balance });
    const res = sent.res;
    if (!res.new_asset) throw new Error("The grid did not return the new sound's id.");
    a.requestBalance?.();
    const item = res.new_inventory_item ? String(res.new_inventory_item) : null;
    if (item) a.inventory?.fetchItems?.([item]).catch(() => {});
    const { bytes, ...about } = snd;
    return {
      assetId: String(res.new_asset),
      ...(item ? { itemId: item } : {}),
      ...about,
      maxSeconds: MAX_SOUND_SECONDS,
      oggBytes: bytes.length,
      fee: `L$${sent.fee}`,
      use: `It is in the account's Sounds folder. A script plays it: llPlaySound("${String(res.new_asset)}", 1.0) (or llTriggerSound, llLoopSound) in a prim with object_script; or put the item in the prim with object_content_add${item ? ` {"item": "${item}"}` : ""} and play it by name.`,
    };
  }

  /** The folder an upload goes in: options.folder (a path), else the top-level folder of its type, else the top. */
  async folderFor(inv, path, type = FOLDER_TEXTURE) {
    if (!inv?.root) throw new Error("The account's inventory is not loaded.");
    if (path) {
      let id = inv.root;
      for (const part of path.split("/").map((x) => x.trim()).filter(Boolean)) {
        await inv.fetch(id);
        const hit = [...inv.kids(id).folders].map((f) => inv.folders.get(f)).find((f) => f && f.name.toLowerCase() === part.toLowerCase());
        if (!hit) throw new Error(`There is no inventory folder "${path}".`);
        id = hit.id;
      }
      return id;
    }
    for (const f of inv.folders.values()) if (!f.library && f.type === type && f.parent === inv.root) return f.id;
    return inv.root;
  }
}

/** The avatar skeleton the page serves (as the avatar renderer loads it), read once; null where there is none. */
let skeletonPromise = null;
function loadSkeleton() {
  if (typeof location === "undefined" || typeof fetch !== "function") return null;
  skeletonPromise ??= fetch("/character/avatar_skeleton.xml")
    .then((r) => (r.ok ? r.text() : null))
    .then((xml) => (xml ? parseSkeleton(xml) : null))
    .catch(() => null)
    .then((sk) => {
      if (!sk) skeletonPromise = null; // try again next time
      return sk;
    });
  return skeletonPromise;
}

/** The grid's reason in a refused upload's answer. */
function gridError(res, status) {
  const e = res?.error;
  const parts = [];
  if (typeof e === "string") parts.push(e);
  else if (e?.message) parts.push(e.message);
  for (const x of e?.errors || []) if (x?.message || x?.error) parts.push(String(x.message || x.error));
  if (res?.message) parts.push(res.message);
  return parts.length ? [...new Set(parts)].join("; ") : status ? `HTTP ${status}` : "no reason given";
}
