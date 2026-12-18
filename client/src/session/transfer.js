// Legacy asset transfer (TransferRequest / TransferInfo / TransferPacket),
// which is how the desktop viewer reads notecards and scripts from inventory:
// the simulator checks the item's permissions and streams the asset in packets.
// Saving goes through the notecard / script upload capabilities.
import { randomUUID, uuidToBytes } from "../net/uuid.js";
import { LLSD } from "../net/llsd.js";
import { md5Bytes } from "../net/md5.js";

const CHANNEL_ASSET = 2;
const SOURCE_SIM_INV_ITEM = 3;
const STATUS = { OK: 0, DONE: 1, SKIP: 2, ABORT: 3, ERROR: -1, UNKNOWN_SOURCE: -2, NO_PERMISSION: -3 };

const XFER_CHUNK = 1000;
const XFER_LAST = 0x80000000;

export class Transfers {
  constructor(agent) {
    this.agent = agent;
    this.active = new Map(); // transfer id -> state
    this.xferDown = new Map(); // xfer id (BigInt) -> download state (files the simulator sends us)
    this.xferUp = new Map(); // xfer id (BigInt) -> upload state (asset data we send)
    this.uploads = new Map(); // asset id -> legacy upload state
    this.taskInv = new Map(); // task uuid -> [resolve]
  }

  handleMessage(name, b, region) {
    if (name === "RequestXfer") return this.onRequestXfer(b.XferID[0], region);
    if (name === "ConfirmXferPacket") return this.onConfirmXfer(b.XferID[0], region);
    if (name === "SendXferPacket") return this.onXferPacket(b.XferID[0], b.DataPacket[0].Data, region);
    if (name === "AbortXfer") return this.onAbortXfer(b.XferID[0]);
    if (name === "AssetUploadComplete") return this.onUploadComplete(b.AssetBlock[0]);
    if (name === "ReplyTaskInventory") {
      const d = b.InventoryData[0];
      const waiters = this.taskInv.get(d.TaskID);
      this.taskInv.delete(d.TaskID);
      for (const w of waiters || []) w({ serial: d.Serial, filename: bytesToStr(d.Filename) });
      return;
    }
    if (name === "TransferInfo") {
      const i = b.TransferInfo[0];
      const t = this.active.get(i.TransferID);
      if (!t) return;
      if (i.Status !== STATUS.OK) return this.finish(t, i.Status);
      t.size = i.Size;
      this.check(t);
    } else if (name === "TransferPacket") {
      const d = b.TransferData[0];
      const t = this.active.get(d.TransferID);
      if (!t) return;
      t.packets.set(d.Packet, d.Data);
      if (d.Status === STATUS.DONE) t.last = d.Packet;
      else if (d.Status !== STATUS.OK) return this.finish(t, d.Status);
      this.check(t);
    }
  }

  check(t) {
    if (t.last === undefined) return;
    for (let i = 0; i <= t.last; i++) if (!t.packets.has(i)) return;
    let len = 0;
    for (let i = 0; i <= t.last; i++) len += t.packets.get(i).length;
    const out = new Uint8Array(len);
    let o = 0;
    for (let i = 0; i <= t.last; i++) {
      out.set(t.packets.get(i), o);
      o += t.packets.get(i).length;
    }
    this.finish(t, STATUS.DONE, t.size ? out.subarray(0, t.size) : out);
  }

  finish(t, status, data) {
    clearTimeout(t.timer);
    this.active.delete(t.id);
    if (status === STATUS.DONE) t.resolve(data);
    else t.reject(new Error(status === STATUS.NO_PERMISSION ? "You don't have permission to open this item" : status === STATUS.UNKNOWN_SOURCE ? "Asset not found" : `Transfer failed (${status})`));
  }

  /** Download the asset behind an inventory item (owner's item, or `taskId` for object contents). */
  fetchItemAsset(item, { taskId = "00000000-0000-0000-0000-000000000000" } = {}) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const params = new Uint8Array(16 * 6 + 4);
      [this.agent.agentId, this.agent.sessionId, item.owner || this.agent.agentId, taskId, item.id, item.assetId].forEach((u, i) => params.set(uuidToBytes(u), i * 16));
      new DataView(params.buffer).setInt32(96, item.type, true);
      const t = { id, packets: new Map(), last: undefined, size: 0, resolve, reject };
      t.timer = setTimeout(() => this.finish(t, STATUS.ERROR), 30000);
      this.active.set(id, t);
      this.agent.region.circuit.send("TransferRequest", { TransferInfo: { TransferID: id, ChannelType: CHANNEL_ASSET, SourceType: SOURCE_SIM_INV_ITEM, Priority: 100, Params: params } }, true);
    });
  }

  /** Two-step upload through an agent-inventory capability (notecards, scripts). */
  async upload(capName, body, bytes) {
    const cap = this.agent.region?.caps?.[capName];
    if (!cap) throw new Error(`${capName} capability not available`);
    const step1 = await this.agent.caps.llsd(cap, body);
    if (!step1?.uploader) {
      const e = step1?.error;
      const err = new Error(step1?.message || (typeof e === "string" ? e : e?.message) || "Upload refused");
      err.grid = step1; // the grid's whole answer (uploads.js reads a refused fee from it)
      throw err;
    }
    const r = await this.agent.caps.request(step1.uploader, { body: bytes, contentType: "application/octet-stream" });
    const { parseAny } = await import("../net/llsd.js");
    const res = parseAny(r.bytes) || {};
    if (!r.ok || (res.state && res.state !== "complete")) throw new Error(res.message || res.error || `Upload failed (HTTP ${r.status})`);
    return res;
  }

  saveNotecard(item, text) {
    return this.upload("UpdateNotecardAgentInventory", { item_id: LLSD.uuid(item.id) }, new TextEncoder().encode(encodeNotecard(text)));
  }

  /** Returns { compiled, errors[] } from the simulator's compiler. */
  saveScript(item, text, mono = true) {
    return this.upload("UpdateScriptAgent", { item_id: LLSD.uuid(item.id), target: mono ? "mono" : "lsl2" }, new TextEncoder().encode(text));
  }

  // ---- object contents (task inventory) -------------------------------------------
  /**
   * The inventory file of an object (RequestTaskInventory -> ReplyTaskInventory,
   * then the file over Xfer). Resolves to its text, "" for an empty object.
   */
  async requestTaskInventory(region, obj, timeout = 15000) {
    const reply = new Promise((resolve, reject) => {
      const list = this.taskInv.get(obj.fullId) || [];
      list.push(resolve);
      this.taskInv.set(obj.fullId, list);
      setTimeout(() => reject(new Error("No reply to the object contents request")), timeout);
    });
    region.circuit.send("RequestTaskInventory", { AgentData: { AgentID: this.agent.agentId, SessionID: this.agent.sessionId }, InventoryData: { LocalID: obj.localId } }, true);
    const { filename } = await reply;
    if (!filename) return "";
    const bytes = await this.downloadXfer(region, filename, timeout);
    return new TextDecoder().decode(bytes);
  }

  /** Ask the simulator for a file by name (RequestXfer) and collect its SendXferPacket stream. */
  downloadXfer(region, filename, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const rnd = crypto.getRandomValues(new Uint32Array(2));
      const id = (BigInt(rnd[0]) << 32n) | BigInt(rnd[1]);
      const st = { chunks: [], size: -1, resolve, reject };
      st.timer = setTimeout(() => {
        this.xferDown.delete(id);
        reject(new Error("File transfer timed out"));
      }, timeout);
      this.xferDown.set(id, st);
      region.circuit.send("RequestXfer", {
        XferID: { ID: id, Filename: stringToBytesZ(filename), FilePath: 4 /* LL_PATH_CACHE */, DeleteOnCompletion: true, UseBigPackets: false, VFileID: NULL_ID, VFileType: -1 },
      }, true);
    });
  }

  onXferPacket(x, data, region) {
    const st = this.xferDown.get(x.ID);
    if (!st) return;
    const num = x.Packet & 0x7fffffff;
    const last = (x.Packet & XFER_LAST) !== 0;
    region?.circuit.send("ConfirmXferPacket", { XferID: { ID: x.ID, Packet: x.Packet >>> 0 } }, true);
    let d = data || new Uint8Array(0);
    if (num === 0 && d.length >= 4) {
      st.size = new DataView(d.buffer, d.byteOffset, 4).getUint32(0, true);
      d = d.subarray(4);
    }
    if (num === st.chunks.length) st.chunks.push(d.slice()); // ignore resends
    if (!last) return;
    clearTimeout(st.timer);
    this.xferDown.delete(x.ID);
    let all = concat(st.chunks);
    if (st.size >= 0 && all.length > st.size) all = all.subarray(0, st.size);
    st.resolve(all);
  }

  onAbortXfer(x) {
    for (const map of [this.xferDown, this.xferUp]) {
      const st = map.get(x.ID);
      if (!st) continue;
      map.delete(x.ID);
      clearTimeout(st.timer);
      st.reject?.(new Error(`Transfer aborted by the simulator (${x.Result})`));
      st.upload?.reject(new Error(`Upload aborted by the simulator (${x.Result})`));
    }
  }

  // ---- legacy asset upload (AssetUploadRequest + Xfer), how viewers save wearables --
  /**
   * Upload an asset with AssetUploadRequest. Small assets go inline; larger ones
   * are pulled by the simulator over Xfer. Resolves to { transactionId, assetId }
   * once AssetUploadComplete reports success; the transaction id then names the
   * asset in CreateInventoryItem / UpdateInventoryItem.
   */
  uploadAsset(region, type, bytes, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const transactionId = randomUUID();
      const assetId = assetIdFor(transactionId, this.agent.secureSessionId);
      const up = { type, bytes, transactionId, assetId, resolve, reject };
      up.timer = setTimeout(() => {
        this.uploads.delete(assetId);
        reject(new Error("The simulator didn't confirm the upload"));
      }, timeout);
      this.uploads.set(assetId, up);
      const inline = bytes.length <= XFER_CHUNK;
      region.circuit.send("AssetUploadRequest", { AssetBlock: { TransactionID: transactionId, Type: type, Tempfile: false, StoreLocal: false, AssetData: inline ? bytes : new Uint8Array(0) } }, true);
    });
  }

  onRequestXfer(x, region) {
    const up = this.uploads.get(String(x.VFileID).toLowerCase()) || (this.uploads.size === 1 ? [...this.uploads.values()][0] : null);
    if (!up) return;
    const st = { upload: up, packet: 0 };
    this.xferUp.set(x.ID, st);
    this.sendXferPacket(region, x.ID, st);
  }

  onConfirmXfer(x, region) {
    const st = this.xferUp.get(x.ID);
    if (!st) return;
    if ((x.Packet & 0x7fffffff) !== st.packet) return;
    if (st.done) {
      this.xferUp.delete(x.ID);
      return;
    }
    st.packet++;
    this.sendXferPacket(region, x.ID, st);
  }

  sendXferPacket(region, id, st) {
    const data = st.upload.bytes;
    let chunk;
    const start = st.packet * XFER_CHUNK;
    if (st.packet === 0) {
      chunk = new Uint8Array(4 + Math.min(XFER_CHUNK, data.length));
      new DataView(chunk.buffer).setUint32(0, data.length, true);
      chunk.set(data.subarray(0, XFER_CHUNK), 4);
    } else chunk = data.subarray(start, start + XFER_CHUNK);
    st.done = start + XFER_CHUNK >= data.length;
    region.circuit.send("SendXferPacket", { XferID: { ID: id, Packet: (st.packet | (st.done ? XFER_LAST : 0)) >>> 0 }, DataPacket: { Data: chunk } }, true);
  }

  onUploadComplete(a) {
    const id = String(a.UUID).toLowerCase();
    const up = this.uploads.get(id);
    if (!up) return;
    this.uploads.delete(id);
    clearTimeout(up.timer);
    if (a.Success) up.resolve({ transactionId: up.transactionId, assetId: id });
    else up.reject(new Error("The simulator refused the upload"));
  }
}

const NULL_ID = "00000000-0000-0000-0000-000000000000";

/** The asset id the simulator gives a legacy upload: md5(transaction id bytes + secure session id bytes). */
export function assetIdFor(transactionId, secureSessionId) {
  const b = new Uint8Array(32);
  b.set(uuidToBytes(transactionId), 0);
  b.set(uuidToBytes(secureSessionId), 16);
  const h = md5Bytes(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function stringToBytesZ(s) {
  const e = new TextEncoder().encode(s);
  const out = new Uint8Array(e.length + 1);
  out.set(e);
  return out;
}

function bytesToStr(b) {
  if (!b) return "";
  let e = b.length;
  while (e > 0 && b[e - 1] === 0) e--;
  return new TextDecoder().decode(b.subarray(0, e));
}

/** Text out of a notecard asset ("Linden text version 2" with embedded-item table). */
export function decodeNotecard(bytes) {
  const s = new TextDecoder().decode(bytes);
  const m = s.match(/Text length (\d+)\n/);
  if (!m) return s; // not a structured notecard: show as is
  const start = m.index + m[0].length;
  // the length counts bytes, not characters
  const enc = new TextEncoder().encode(s.slice(start));
  return new TextDecoder().decode(enc.subarray(0, Number(m[1])));
}

/** Notecard asset text for plain text (no embedded inventory). */
export function encodeNotecard(text) {
  const n = new TextEncoder().encode(text).length;
  return `Linden text version 2\n{\nLLEmbeddedItems version 1\n{\ncount 0\n}\nText length ${n}\n${text}}\n`;
}
