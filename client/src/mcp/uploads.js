// Texture uploads through the MCP interface (docs/mcp.md §6): an agent asks
// for a URL (upload_begin), PUTs a picture's bytes to it, and the page turns
// them into a Second Life texture: scaled to power-of-two sides, encoded as
// JPEG 2000 and sent up through the NewFileAgentInventory capability, which
// charges the account the grid's upload fee.
//
// The URL is the relay's or the desktop app's (/mcp/upload/<route>/<id>);
// they pass the bytes here. Its id is random and good for one file within 30
// minutes: the URL is its own permission. Uploads are
// kept in the page while it is open.
import { LLSD } from "../net/llsd.js";
import { uploadPrice } from "../session/upload-price.js";
import { imageToTexture, MAX_SIDE } from "./j2k.js";

export const UPLOAD_TTL = 30 * 60; // seconds
export const MAX_UPLOAD = 16 * 1024 * 1024;
export const MAX_WAITING = 20;
const PERM = { MOVE: 0x80000, MODIFY: 0x4000, COPY: 0x8000, TRANSFER: 0x2000 };
const FOLDER_TEXTURE = 0;

export class UploadError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function checkOptions(o = {}) {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new UploadError("options is an object.");
  const out = {};
  for (const k of Object.keys(o)) if (!["maxSize", "lossless", "folder", "description"].includes(k)) throw new UploadError(`Unknown option "${k}": maxSize, lossless, folder, description.`);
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
   */
  constructor({ base, toTexture = imageToTexture } = {}) {
    this.base = base;
    this.toTexture = toTexture;
    this.list_ = new Map(); // id -> upload
  }

  price(session) {
    return session.agent ? uploadPrice(session.agent) : Promise.resolve(null);
  }

  sweep() {
    const now = Date.now();
    for (const [id, u] of this.list_) {
      if (u.state === "waiting" && now - u.created > UPLOAD_TTL * 1000) u.state = "lapsed";
      if (now - u.created > 6 * 3600 * 1000) this.list_.delete(id);
    }
  }

  async begin(session, name, options) {
    this.sweep();
    const opts = checkOptions(options);
    const waiting = [...this.list_.values()].filter((u) => u.state === "waiting").length;
    if (waiting >= MAX_WAITING) throw new UploadError(`There are ${MAX_WAITING} uploads waiting for their file already. Send those, or wait for them to lapse (30 minutes).`);
    const nm = String(name || "").trim().slice(0, 63) || "Texture";
    const id = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const price = await this.price(session).catch(() => null);
    const u = { id, session, name: nm, options: opts, state: "waiting", created: Date.now(), price };
    this.list_.set(id, u);
    return { id, name: nm, url: `${this.base()}/${id}`, expiresIn: UPLOAD_TTL, maxBytes: MAX_UPLOAD, price };
  }

  view(u) {
    return {
      uploadId: u.id,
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
    const price = (await this.price(s).catch(() => null)) ?? u.price ?? 0;
    if (price > 0 && s.balance !== null && s.balance < price) throw new Error(`The upload costs L$${price} and ${a.fullName} has L$${s.balance}.`);
    const tex = await this.toTexture(data, { maxSize: u.options.maxSize || 1024, lossless: u.options.lossless });
    const folder = await this.folderFor(a.inventory, u.options.folder);
    s.system(`AI agent: uploading texture "${u.name}" (${tex.width}×${tex.height}${price ? `, L$${price}` : ""})`);
    const res = await a.transfers.upload("NewFileAgentInventory", {
      folder_id: LLSD.uuid(folder),
      asset_type: "texture",
      inventory_type: "texture",
      name: u.name,
      description: u.options.description || "Uploaded by an AI agent (Jitteron Multiviewer)",
      everyone_mask: LLSD.int(0),
      group_mask: LLSD.int(0),
      next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
      expected_upload_cost: LLSD.int(price || 0),
    }, tex.bytes);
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
      ...(price ? { fee: `L$${price}` } : {}),
      use: `Put it on a prim with object_texture {"object": "…", "texture": "${String(res.new_asset)}"}.`,
    };
  }

  /** The folder a texture goes in: options.folder (a path), else the Textures folder, else the top. */
  async folderFor(inv, path) {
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
    for (const f of inv.folders.values()) if (!f.library && f.type === FOLDER_TEXTURE && f.parent === inv.root) return f.id;
    return inv.root;
  }
}
