// LLUDP packet + message codec driven by the parsed message template.
//
// Packet layout:
//   [flags u8][sequence u32 BE][extra-header length u8][extra header ...]
//   [message id 1/2/4 bytes][message body (little endian fields)]
//   [appended acks u32 BE ...][ack count u8]            (if FLAG_ACK)
// Everything after the 6-byte header (except appended acks) may be zero-coded:
// a 0x00 byte is followed by the number of zero bytes it stands for.

import { uuidFromBytes, uuidToBytes } from "./uuid.js";

export const FLAG_ZEROCODED = 0x80;
export const FLAG_RELIABLE = 0x40;
export const FLAG_RESENT = 0x20;
export const FLAG_ACK = 0x10;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

export function zeroDecode(src, start) {
  const out = [];
  for (let i = start; i < src.length; i++) {
    const b = src[i];
    if (b === 0) {
      const n = i + 1 < src.length ? src[++i] : 1;
      for (let k = 0; k < n; k++) out.push(0);
    } else out.push(b);
  }
  return Uint8Array.from(out);
}

export function zeroEncode(src, start) {
  const out = [];
  for (let i = 0; i < start; i++) out.push(src[i]);
  let zeros = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === 0) {
      zeros++;
      if (zeros === 255) {
        out.push(0, 255);
        zeros = 0;
      }
    } else {
      if (zeros) {
        out.push(0, zeros);
        zeros = 0;
      }
      out.push(src[i]);
    }
  }
  if (zeros) out.push(0, zeros);
  return Uint8Array.from(out);
}

/** Bytes of a Variable field as a string (trailing NUL stripped). */
export function bytesToString(v) {
  if (!v) return "";
  if (typeof v === "string") return v;
  let end = v.length;
  while (end > 0 && v[end - 1] === 0) end--;
  return textDecoder.decode(v.subarray(0, end));
}

export function stringToBytes(s, nulTerminate = true) {
  const b = textEncoder.encode(s ?? "");
  if (!nulTerminate) return b;
  const out = new Uint8Array(b.length + 1);
  out.set(b);
  return out;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
class Reader {
  constructor(bytes, pos = 0) {
    this.b = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = pos;
  }
  need(n) {
    if (this.pos + n > this.b.length) throw new RangeError("message truncated");
  }
  u8() { this.need(1); return this.b[this.pos++]; }
  field(type, size) {
    const dv = this.dv;
    let p = this.pos;
    let v;
    switch (type) {
      case "U8": this.need(1); v = this.b[p]; break;
      case "S8": this.need(1); v = dv.getInt8(p); break;
      case "BOOL": this.need(1); v = this.b[p] !== 0; break;
      case "U16": this.need(2); v = dv.getUint16(p, true); break;
      case "S16": this.need(2); v = dv.getInt16(p, true); break;
      case "U32": this.need(4); v = dv.getUint32(p, true); break;
      case "S32": this.need(4); v = dv.getInt32(p, true); break;
      case "F32": this.need(4); v = dv.getFloat32(p, true); break;
      case "F64": this.need(8); v = dv.getFloat64(p, true); break;
      case "U64": this.need(8); v = dv.getBigUint64(p, true); break;
      case "S64": this.need(8); v = dv.getBigInt64(p, true); break;
      case "IPADDR": this.need(4); v = `${this.b[p]}.${this.b[p + 1]}.${this.b[p + 2]}.${this.b[p + 3]}`; break;
      case "IPPORT": this.need(2); v = dv.getUint16(p, false); break;
      case "LLUUID": this.need(16); v = uuidFromBytes(this.b, p); break;
      case "LLVector3": this.need(12); v = [dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true)]; break;
      case "LLVector3d": this.need(24); v = [dv.getFloat64(p, true), dv.getFloat64(p + 8, true), dv.getFloat64(p + 16, true)]; break;
      case "LLVector4": this.need(16); v = [dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true), dv.getFloat32(p + 12, true)]; break;
      case "LLQuaternion": {
        this.need(12);
        const x = dv.getFloat32(p, true), y = dv.getFloat32(p + 4, true), z = dv.getFloat32(p + 8, true);
        const t = 1 - (x * x + y * y + z * z);
        v = [x, y, z, t > 0 ? Math.sqrt(t) : 0];
        break;
      }
      case "Fixed": this.need(size); v = this.b.slice(p, p + size); break;
      case "Variable": {
        let len;
        if (size === 1) { this.need(1); len = this.b[p]; p += 1; }
        else { this.need(2); len = dv.getUint16(p, true); p += 2; }
        this.pos = p;
        this.need(len);
        v = this.b.slice(p, p + len);
        this.pos = p + len;
        return v;
      }
      default: throw new Error(`unknown field type ${type}`);
    }
    this.pos = p + (type === "Fixed" ? size : FIXED_SIZE[type]);
    return v;
  }
}

const FIXED_SIZE = {
  U8: 1, S8: 1, BOOL: 1, U16: 2, S16: 2, U32: 4, S32: 4, F32: 4, F64: 8, U64: 8, S64: 8,
  IPADDR: 4, IPPORT: 2, LLUUID: 16, LLVector3: 12, LLVector3d: 24, LLVector4: 16, LLQuaternion: 12,
};

export class MessageCodec {
  constructor(template) {
    this.t = template;
  }

  /** Decode a raw packet. Returns { flags, seq, reliable, acks, name, blocks } */
  decodePacket(raw) {
    if (raw.length < 7) throw new RangeError("packet too short");
    const flags = raw[0];
    const seq = ((raw[1] << 24) | (raw[2] << 16) | (raw[3] << 8) | raw[4]) >>> 0;
    const extra = raw[5];
    let data = raw;
    const acks = [];
    if (flags & FLAG_ACK) {
      const n = data[data.length - 1];
      let end = data.length - 1 - n * 4;
      for (let k = 0; k < n; k++) {
        const o = end + k * 4;
        acks.push(((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0);
      }
      data = data.subarray(0, end);
    }
    if (flags & FLAG_ZEROCODED) {
      const decoded = zeroDecode(data, 6);
      const full = new Uint8Array(6 + decoded.length);
      full.set(data.subarray(0, 6));
      full.set(decoded, 6);
      data = full;
    }
    let pos = 6 + extra;
    let id;
    if (data[pos] !== 0xff) {
      id = data[pos];
      pos += 1;
    } else if (data[pos + 1] !== 0xff) {
      id = 0xff00 + data[pos + 1];
      pos += 2;
    } else if (data[pos + 2] !== 0xff) {
      id = (0xffff0000 + ((data[pos + 2] << 8) | data[pos + 3])) >>> 0;
      pos += 4;
    } else {
      id = (0xffffff00 + data[pos + 3]) >>> 0;
      pos += 4;
    }
    const def = this.t.byId.get(id);
    const packet = { flags, seq, reliable: !!(flags & FLAG_RELIABLE), resent: !!(flags & FLAG_RESENT), acks, id, name: def?.name, blocks: null };
    if (!def) return packet;
    const r = new Reader(data, pos);
    const blocks = {};
    for (const b of def.blocks) {
      let count = b.count;
      if (b.quantity === "Variable") {
        if (r.pos >= data.length) count = 0;
        else count = r.u8();
      }
      const list = [];
      for (let k = 0; k < count; k++) {
        const o = {};
        for (const f of b.fields) o[f.name] = r.field(f.type, f.size);
        list.push(o);
      }
      blocks[b.name] = list;
    }
    packet.blocks = blocks;
    return packet;
  }

  /**
   * Encode a message body (without header). `blocks` maps block name to an
   * object (Single) or array of objects.
   */
  encodeBody(name, blocks) {
    const def = this.t.byName.get(name);
    if (!def) throw new Error(`unknown message ${name}`);
    const parts = [];
    let size = 0;
    const push = (u8) => {
      parts.push(u8);
      size += u8.length;
    };
    // id
    if (def.frequency === "High") push(Uint8Array.of(def.number));
    else if (def.frequency === "Medium") push(Uint8Array.of(0xff, def.number));
    else if (def.frequency === "Low") push(Uint8Array.of(0xff, 0xff, (def.number >> 8) & 0xff, def.number & 0xff));
    else push(Uint8Array.of(0xff, 0xff, 0xff, def.number & 0xff));

    for (const b of def.blocks) {
      let list = blocks[b.name];
      if (list === undefined || list === null) list = [];
      if (!Array.isArray(list)) list = [list];
      if (b.quantity === "Single") {
        if (list.length < 1) list = [{}];
        list = list.slice(0, 1);
      } else if (b.quantity === "Multiple") {
        while (list.length < b.count) list.push({});
        list = list.slice(0, b.count);
      } else {
        if (list.length > 255) throw new Error(`${name}.${b.name}: too many blocks`);
        push(Uint8Array.of(list.length));
      }
      for (const item of list) {
        for (const f of b.fields) push(encodeField(f, item[f.name], `${name}.${b.name}.${f.name}`));
      }
    }
    const out = new Uint8Array(size);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return { def, body: out };
  }

  buildPacket(name, blocks, seq, { reliable = false, acks = [] } = {}) {
    const { def, body } = this.encodeBody(name, blocks);
    let flags = reliable ? FLAG_RELIABLE : 0;
    const header = new Uint8Array(6 + body.length);
    header.set(body, 6);
    let packet = header;
    if (def.zerocoded) {
      const enc = zeroEncode(header, 6);
      if (enc.length < header.length) {
        packet = enc;
        flags |= FLAG_ZEROCODED;
      }
    }
    if (acks.length) flags |= FLAG_ACK;
    const total = packet.length + (acks.length ? acks.length * 4 + 1 : 0);
    const out = new Uint8Array(total);
    out.set(packet);
    out[0] = flags;
    out[1] = (seq >>> 24) & 0xff;
    out[2] = (seq >>> 16) & 0xff;
    out[3] = (seq >>> 8) & 0xff;
    out[4] = seq & 0xff;
    out[5] = 0;
    if (acks.length) {
      let o = packet.length;
      for (const a of acks) {
        out[o++] = (a >>> 24) & 0xff;
        out[o++] = (a >>> 16) & 0xff;
        out[o++] = (a >>> 8) & 0xff;
        out[o++] = a & 0xff;
      }
      out[o] = acks.length;
    }
    return out;
  }
}

function encodeField(f, v, path) {
  const n = (x) => Number(x ?? 0);
  let b, dv;
  const alloc = (size) => {
    b = new Uint8Array(size);
    dv = new DataView(b.buffer);
  };
  switch (f.type) {
    case "U8": alloc(1); b[0] = n(v) & 0xff; return b;
    case "S8": alloc(1); dv.setInt8(0, n(v)); return b;
    case "BOOL": alloc(1); b[0] = v ? 1 : 0; return b;
    case "U16": alloc(2); dv.setUint16(0, n(v), true); return b;
    case "S16": alloc(2); dv.setInt16(0, n(v), true); return b;
    case "U32": alloc(4); dv.setUint32(0, n(v) >>> 0, true); return b;
    case "S32": alloc(4); dv.setInt32(0, n(v), true); return b;
    case "F32": alloc(4); dv.setFloat32(0, n(v), true); return b;
    case "F64": alloc(8); dv.setFloat64(0, n(v), true); return b;
    case "U64": alloc(8); dv.setBigUint64(0, BigInt(v ?? 0), true); return b;
    case "S64": alloc(8); dv.setBigInt64(0, BigInt(v ?? 0), true); return b;
    case "IPADDR": {
      alloc(4);
      const p = String(v || "0.0.0.0").split(".").map(Number);
      b.set(p.slice(0, 4));
      return b;
    }
    case "IPPORT": alloc(2); dv.setUint16(0, n(v), false); return b;
    case "LLUUID": return uuidToBytes(v);
    case "LLVector3":
    case "LLVector4":
    case "LLVector3d": {
      const cnt = f.type === "LLVector4" ? 4 : 3;
      const w = f.type === "LLVector3d" ? 8 : 4;
      alloc(cnt * w);
      const a = v || [];
      for (let k = 0; k < cnt; k++) {
        if (w === 8) dv.setFloat64(k * 8, n(a[k]), true);
        else dv.setFloat32(k * 4, n(a[k]), true);
      }
      return b;
    }
    case "LLQuaternion": {
      alloc(12);
      let [x = 0, y = 0, z = 0, w = 1] = v || [];
      const len = Math.hypot(x, y, z, w) || 1;
      x /= len; y /= len; z /= len; w /= len;
      if (w < 0) { x = -x; y = -y; z = -z; }
      dv.setFloat32(0, x, true);
      dv.setFloat32(4, y, true);
      dv.setFloat32(8, z, true);
      return b;
    }
    case "Fixed": {
      alloc(f.size);
      if (v) b.set(v.subarray ? v.subarray(0, f.size) : v.slice(0, f.size));
      return b;
    }
    case "Variable": {
      let data = v ?? new Uint8Array(0);
      if (typeof data === "string") data = stringToBytes(data, true);
      const max = f.size === 1 ? 255 : 65535;
      if (data.length > max) data = data.subarray(0, max);
      const out = new Uint8Array(f.size + data.length);
      if (f.size === 1) out[0] = data.length;
      else {
        out[0] = data.length & 0xff;
        out[1] = data.length >> 8;
      }
      out.set(data, f.size);
      return out;
    }
    default:
      throw new Error(`cannot encode ${f.type} at ${path}`);
  }
}
