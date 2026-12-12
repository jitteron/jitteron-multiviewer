// LLSD (Linden Lab Structured Data): XML serializer/parser and binary parser.
// Special JS representations:
//   UUID    -> { __llsd: "uuid", v: "xxxxxxxx-..." } when serializing (parsed as string)
//   binary  -> Uint8Array
//   date    -> Date
//   URI     -> string
//   integers parse as Number, reals as Number; use LLSD.real(x) / LLSD.int(x) to force a type.
import { uuidFromBytes } from "./uuid.js";

export const LLSD = {
  uuid: (v) => ({ __llsd: "uuid", v }),
  real: (v) => ({ __llsd: "real", v }),
  int: (v) => ({ __llsd: "integer", v }),
  uri: (v) => ({ __llsd: "uri", v }),
  binary: (v) => v,
};

function esc(s) {
  return String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);
}

function b64encode(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function b64decode(s) {
  const bin = atob(s.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toXmlValue(v) {
  if (v === null || v === undefined) return "<undef/>";
  if (v instanceof Uint8Array) return `<binary encoding="base64">${b64encode(v)}</binary>`;
  if (v instanceof Date) return `<date>${v.toISOString()}</date>`;
  if (Array.isArray(v)) return `<array>${v.map(toXmlValue).join("")}</array>`;
  if (typeof v === "object" && v.__llsd) {
    if (v.__llsd === "uuid") return `<uuid>${esc(v.v)}</uuid>`;
    if (v.__llsd === "real") return `<real>${Number(v.v)}</real>`;
    if (v.__llsd === "integer") return `<integer>${Math.trunc(Number(v.v))}</integer>`;
    if (v.__llsd === "uri") return `<uri>${esc(v.v)}</uri>`;
  }
  switch (typeof v) {
    case "boolean":
      return `<boolean>${v ? "true" : "false"}</boolean>`;
    case "number":
      return Number.isInteger(v) ? `<integer>${v}</integer>` : `<real>${v}</real>`;
    case "bigint":
      return `<integer>${v}</integer>`;
    case "string":
      return `<string>${esc(v)}</string>`;
    case "object":
      return `<map>${Object.entries(v)
        .map(([k, val]) => `<key>${esc(k)}</key>${toXmlValue(val)}`)
        .join("")}</map>`;
  }
  return "<undef/>";
}

export function toXML(v) {
  return `<?xml version="1.0" ?><llsd>${toXmlValue(v)}</llsd>`;
}

function unesc(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}

/** Parse LLSD XML without DOMParser (works in workers and Node too). */
export function fromXML(xml) {
  const re = /<(\/?)([a-zA-Z0-9_]+)((?:\s+[^>]*?)?)(\/?)>|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|([^<]+)/g;
  const tokens = [];
  let m;
  while ((m = re.exec(xml))) {
    if (m[2]) tokens.push({ close: !!m[1], name: m[2], attrs: m[3], self: !!m[4] });
    else if (m[5] !== undefined) tokens.push({ text: m[5] });
  }
  let i = 0;
  const skip = () => {
    while (i < tokens.length && tokens[i].text !== undefined && !tokens[i].text.trim()) i++;
  };
  const text = (name) => {
    let s = "";
    while (i < tokens.length && tokens[i].text !== undefined) s += tokens[i++].text;
    if (!tokens[i] || !tokens[i].close || tokens[i].name !== name) throw new Error(`LLSD: expected </${name}>`);
    i++;
    return unesc(s);
  };
  function value() {
    skip();
    const t = tokens[i++];
    if (!t || t.close) throw new Error("LLSD: unexpected token");
    if (t.self) {
      switch (t.name) {
        case "map": return {};
        case "array": return [];
        case "string": case "uri": case "key": return "";
        case "integer": case "real": return 0;
        case "boolean": return false;
        case "uuid": return "00000000-0000-0000-0000-000000000000";
        case "binary": return new Uint8Array(0);
        default: return undefined;
      }
    }
    switch (t.name) {
      case "undef": text("undef"); return undefined;
      case "string": case "uri": return text(t.name);
      case "integer": return parseInt(text("integer"), 10) || 0;
      case "real": { const s = text("real").trim(); return s === "nan" ? NaN : parseFloat(s) || 0; }
      case "boolean": { const s = text("boolean").trim(); return s === "true" || s === "1"; }
      case "uuid": return text("uuid").trim() || "00000000-0000-0000-0000-000000000000";
      case "date": return new Date(text("date").trim());
      case "binary": return b64decode(text("binary"));
      case "array": {
        const out = [];
        for (;;) {
          skip();
          if (tokens[i].close && tokens[i].name === "array") { i++; return out; }
          out.push(value());
        }
      }
      case "map": {
        const out = {};
        for (;;) {
          skip();
          const k = tokens[i];
          if (k.close && k.name === "map") { i++; return out; }
          i++;
          if (k.name !== "key") throw new Error("LLSD: expected <key>");
          const key = k.self ? "" : text("key");
          out[key] = value();
        }
      }
      default:
        throw new Error(`LLSD: unknown element ${t.name}`);
    }
  }
  while (i < tokens.length && !(tokens[i].name === "llsd" && !tokens[i].close)) i++;
  if (i >= tokens.length) throw new Error("LLSD: no <llsd> root");
  if (tokens[i].self) return undefined;
  i++;
  skip();
  if (tokens[i] && tokens[i].close && tokens[i].name === "llsd") return undefined;
  return value();
}

/**
 * Parse binary LLSD starting at `offset`. Returns { value, end } where `end`
 * is the offset just past the value (mesh assets rely on this for the header size).
 */
export function fromBinary(bytes, offset = 0) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = offset;
  const dec = new TextDecoder();
  // optional "<? LLSD/Binary ?>\n" header
  if (bytes[p] === 0x3c && bytes[p + 1] === 0x3f) {
    while (p < bytes.length && bytes[p] !== 0x0a) p++;
    p++;
  }
  function str() {
    const n = dv.getUint32(p, false);
    p += 4;
    const s = dec.decode(bytes.subarray(p, p + n));
    p += n;
    return s;
  }
  function val() {
    const c = String.fromCharCode(bytes[p++]);
    switch (c) {
      case "!": return undefined;
      case "1": return true;
      case "0": return false;
      case "i": { const v = dv.getInt32(p, false); p += 4; return v; }
      case "r": { const v = dv.getFloat64(p, false); p += 8; return v; }
      case "u": { const v = uuidFromBytes(bytes, p); p += 16; return v; }
      case "b": { const n = dv.getUint32(p, false); p += 4; const v = bytes.slice(p, p + n); p += n; return v; }
      case "s": case "l": return str();
      case "d": { const v = dv.getFloat64(p, true); p += 8; return new Date(v * 1000); }
      case "[": {
        const n = dv.getUint32(p, false);
        p += 4;
        const out = new Array(n);
        for (let k = 0; k < n; k++) out[k] = val();
        p++; // ']'
        return out;
      }
      case "{": {
        const n = dv.getUint32(p, false);
        p += 4;
        const out = {};
        for (let k = 0; k < n; k++) {
          const kc = String.fromCharCode(bytes[p++]); // 'k'
          if (kc !== "k" && kc !== "s") throw new Error("LLSD binary: bad key");
          const key = str();
          out[key] = val();
        }
        p++; // '}'
        return out;
      }
      default:
        throw new Error(`LLSD binary: unknown type '${c}' at ${p - 1}`);
    }
  }
  const value = val();
  return { value, end: p };
}

/** Parse an LLSD response body by sniffing its format. */
export function parseAny(bytes) {
  if (!bytes || !bytes.length) return undefined;
  let k = 0;
  while (k < bytes.length && (bytes[k] === 0x20 || bytes[k] === 0x0a || bytes[k] === 0x0d || bytes[k] === 0x09)) k++;
  const head = new TextDecoder().decode(bytes.subarray(k, k + 24));
  if (head.startsWith("<? LLSD/Binary")) return fromBinary(bytes, k).value;
  if (head.startsWith("<")) return fromXML(new TextDecoder().decode(bytes));
  return fromBinary(bytes, k).value;
}

/** Serialize to binary LLSD (no header). Uint8Array -> binary, integers -> 'i', other numbers -> 'r'. */
export function toBinary(v) {
  const parts = [];
  let size = 0;
  const push = (u8) => {
    parts.push(u8);
    size += u8.length;
  };
  const byte = (c) => push(Uint8Array.of(typeof c === "string" ? c.charCodeAt(0) : c));
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false);
    push(b);
  };
  const enc = new TextEncoder();
  const write = (x) => {
    if (x === null || x === undefined) return byte("!");
    if (x === true || x === false) return byte(x ? "1" : "0");
    if (x instanceof Uint8Array) {
      byte("b");
      u32(x.length);
      return push(x);
    }
    if (Array.isArray(x)) {
      byte("[");
      u32(x.length);
      x.forEach(write);
      return byte("]");
    }
    if (typeof x === "object" && x.__llsd === "uuid") {
      byte("u");
      const h = String(x.v).replace(/-/g, "");
      const b = new Uint8Array(16);
      for (let i = 0; i < 16; i++) b[i] = parseInt(h.substr(i * 2, 2), 16) || 0;
      return push(b);
    }
    if (typeof x === "number") {
      if (Number.isInteger(x) && Math.abs(x) < 2 ** 31) {
        byte("i");
        const b = new Uint8Array(4);
        new DataView(b.buffer).setInt32(0, x, false);
        return push(b);
      }
      byte("r");
      const b = new Uint8Array(8);
      new DataView(b.buffer).setFloat64(0, x, false);
      return push(b);
    }
    if (typeof x === "string") {
      const s = enc.encode(x);
      byte("s");
      u32(s.length);
      return push(s);
    }
    const keys = Object.keys(x);
    byte("{");
    u32(keys.length);
    for (const k of keys) {
      const kb = enc.encode(k);
      byte("k");
      u32(kb.length);
      push(kb);
      write(x[k]);
    }
    byte("}");
  };
  write(v);
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Parse LLSD notation ("{'id':i12,'od':[{'bc':[r1,r1,r1,r0.5]}]}"), the
 * format of the simulator's GenericStreamingMessage payloads (glTF material
 * overrides). Supports maps, arrays, strings ('..', "..", s(n)"raw"), i, r,
 * u, b64/b16 binary, d dates, l URIs, booleans and undef.
 */
export function fromNotation(input) {
  const s = typeof input === "string" ? input : new TextDecoder().decode(input);
  let p = 0;
  const ws = () => {
    while (p < s.length && /\s/.test(s[p])) p++;
  };
  const fail = (what) => {
    throw new Error(`LLSD notation: ${what} at ${p}`);
  };
  const quoted = () => {
    const q = s[p++];
    let out = "";
    while (p < s.length && s[p] !== q) {
      if (s[p] === "\\") {
        p++;
        const c = s[p++];
        if (c === "x") {
          out += String.fromCharCode(parseInt(s.substr(p, 2), 16));
          p += 2;
        } else out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", a: "\x07", v: "\v" }[c] ?? c;
      } else out += s[p++];
    }
    if (s[p] !== q) fail("unterminated string");
    p++;
    return out;
  };
  const number = () => {
    const m = /^[-+]?(?:nan|inf|\d*\.?\d+(?:[eE][-+]?\d+)?)?/i.exec(s.slice(p));
    p += m[0].length;
    const t = m[0].toLowerCase();
    if (t.endsWith("nan")) return NaN;
    if (t.endsWith("inf")) return t.startsWith("-") ? -Infinity : Infinity;
    return t ? Number(t) : 0;
  };
  const value = () => {
    ws();
    const c = s[p];
    switch (c) {
      case "{": {
        p++;
        const out = {};
        for (;;) {
          ws();
          if (s[p] === ",") { p++; continue; }
          if (s[p] === "}") { p++; return out; }
          if (s[p] !== "'" && s[p] !== '"') fail("map key");
          const k = quoted();
          ws();
          if (s[p++] !== ":") fail("':' after key");
          out[k] = value();
        }
      }
      case "[": {
        p++;
        const out = [];
        for (;;) {
          ws();
          if (s[p] === ",") { p++; continue; }
          if (s[p] === "]") { p++; return out; }
          out.push(value());
        }
      }
      case "'":
      case '"':
        return quoted();
      case "!":
        p++;
        return null;
      case "i":
        p++;
        return Math.trunc(number());
      case "r":
        p++;
        return number();
      case "u":
        p++;
        p += 36;
        return s.slice(p - 36, p).toLowerCase();
      case "d":
      case "l": {
        p++;
        const t = quoted();
        return c === "d" ? new Date(t) : t;
      }
      case "s": {
        p++;
        if (s[p++] !== "(") fail("s(");
        const end = s.indexOf(")", p);
        const n = Number(s.slice(p, end));
        p = end + 1;
        const q = s[p++];
        const out = s.substr(p, n);
        p += n;
        if (s[p++] !== q) fail("raw string end");
        return out;
      }
      case "b": {
        if (s.startsWith("b64", p) || s.startsWith("b16", p)) {
          const base = s[p + 1] === "6" ? 64 : 16;
          p += 3;
          const t = quoted();
          if (base === 64) return b64decode(t);
          const out = new Uint8Array(t.length >> 1);
          for (let i = 0; i < out.length; i++) out[i] = parseInt(t.substr(i * 2, 2), 16);
          return out;
        }
        break;
      }
      case "t":
      case "T":
        p += s.slice(p, p + 4).toLowerCase() === "true" ? 4 : 1;
        return true;
      case "f":
      case "F":
        p += s.slice(p, p + 5).toLowerCase() === "false" ? 5 : 1;
        return false;
      case "1":
        p++;
        return true;
      case "0":
        p++;
        return false;
    }
    fail(`unexpected '${c}'`);
  };
  return value();
}
