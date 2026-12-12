export const NULL_UUID = "00000000-0000-0000-0000-000000000000";

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function uuidFromBytes(b, o = 0) {
  let s = "";
  for (let i = 0; i < 16; i++) {
    s += HEX[b[o + i]];
    if (i === 3 || i === 5 || i === 7 || i === 9) s += "-";
  }
  return s;
}

export function uuidToBytes(u) {
  const out = new Uint8Array(16);
  const hex = String(u || NULL_UUID).replace(/-/g, "");
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
  return out;
}

export function randomUUID() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return uuidFromBytes(b);
}

export function isNullUUID(u) {
  return !u || u === NULL_UUID;
}

/** XOR two UUIDs (used for IM session ids). */
export function uuidXor(a, b) {
  const x = uuidToBytes(a), y = uuidToBytes(b);
  for (let i = 0; i < 16; i++) x[i] ^= y[i];
  return uuidFromBytes(x);
}
