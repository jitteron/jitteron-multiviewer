// Pictures and videos of the 3D view: what the files are called, which kind a
// file is, and making a recorded WebM say how long it is. The files go where
// the chat logs go (chatlog/store.js), in the account's folder beside them.

const pad = (n, w = 2) => String(n).padStart(w, "0");

const TYPES = {
  jpg: ["picture", "image/jpeg"],
  jpeg: ["picture", "image/jpeg"],
  png: ["picture", "image/png"],
  webm: ["video", "video/webm"],
  mp4: ["video", "video/mp4"],
};
const ext = (file) => /\.([a-z0-9]+)$/i.exec(String(file))?.[1].toLowerCase() || "";

/** "picture", "video", or null for a file that is neither of ours. */
export function kindOf(file) {
  const t = TYPES[ext(file)];
  if (!t) return null;
  const kind = /^Snapshot /.test(file) ? "picture" : /^Video /.test(file) ? "video" : null;
  return kind === t[0] ? kind : null;
}
export const isMedia = (file) => kindOf(file) !== null;
export const mimeOf = (file) => TYPES[ext(file)]?.[1] || "application/octet-stream";

/** "Snapshot 2026-12-21 14.03.05.jpg" / "Video 2026-12-21 14.03.05.webm"; `n` > 1 for another in the same second. */
export function mediaName(kind, extension, d = new Date(), n = 1) {
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  return `${kind === "video" ? "Video" : "Snapshot"} ${day} ${time}${n > 1 ? ` (${n})` : ""}.${extension}`;
}

/** When a file of ours was made, from its name (ms), or null. */
export function takenAt(file) {
  const m = /^(?:Snapshot|Video) (\d{4})-(\d\d)-(\d\d) (\d\d)\.(\d\d)\.(\d\d)/.exec(file);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}

/** "0:07", "12:34", "1:02:03". */
export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** The container a MediaRecorder here can write, best first: { mime, ext } or null. */
export function recorderType(MR = globalThis.MediaRecorder) {
  if (!MR?.isTypeSupported) return null;
  const types = [
    ["video/webm;codecs=vp9,opus", "webm"],
    ["video/webm;codecs=vp8,opus", "webm"],
    ["video/webm", "webm"],
    ["video/mp4", "mp4"],
  ];
  for (const [mime, extension] of types) if (MR.isTypeSupported(mime)) return { mime, ext: extension };
  return null;
}

// ---- WebM: the length of a recording ----------------------------------------------------------
// A MediaRecorder writes its WebM as a stream, so the file doesn't say how long
// it is and players show no length and can't seek well. The length goes in the
// Segment's Info element, which is at the start of the file.
const ID_EBML = 0x1a45dfa3, ID_SEGMENT = 0x18538067, ID_INFO = 0x1549a966, ID_CLUSTER = 0x1f43b675;
const ID_SCALE = 0x2ad7b1, ID_DURATION = 0x4489;

/** An element's header at `at`: { id, size (null when unknown), sizeAt, sizeLen, data (where its content starts) } or null. */
function header(b, at) {
  if (at >= b.length) return null;
  const idLen = Math.clz32(b[at]) - 23;
  if (idLen < 1 || idLen > 4 || at + idLen >= b.length) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[at + i];
  const sizeAt = at + idLen;
  const sizeLen = Math.clz32(b[sizeAt]) - 23;
  if (sizeLen < 1 || sizeLen > 8 || sizeAt + sizeLen > b.length) return null;
  let size = b[sizeAt] & (0xff >> sizeLen);
  let unknown = size === 0xff >> sizeLen;
  for (let i = 1; i < sizeLen; i++) {
    size = size * 256 + b[sizeAt + i];
    unknown &&= b[sizeAt + i] === 0xff;
  }
  return { id, size: unknown ? null : size, sizeAt, sizeLen, data: sizeAt + sizeLen };
}

/** A size as an EBML number `len` bytes long, or null when it doesn't fit. */
function sizeBytes(size, len) {
  if (size >= 2 ** (7 * len) - 1) return null;
  const out = new Uint8Array(len);
  let v = size;
  for (let i = len - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

/**
 * The start of a WebM file with its length written in. `head` is the first
 * bytes of the file (the Info element must be whole in it). Returns
 * { bytes, upTo }: `bytes` replaces the file's first `upTo` bytes; or null
 * when the file already says how long it is, or isn't a WebM we can read.
 */
export function webmWithDuration(head, ms) {
  const b = head;
  const ebml = header(b, 0);
  if (!ebml || ebml.id !== ID_EBML || ebml.size === null) return null;
  const seg = header(b, ebml.data + ebml.size);
  if (!seg || seg.id !== ID_SEGMENT) return null;
  let at = seg.data;
  let info = null;
  for (;;) {
    const h = header(b, at);
    if (!h || h.id === ID_CLUSTER || h.size === null) return null;
    if (h.id === ID_INFO) {
      info = h;
      break;
    }
    at = h.data + h.size;
  }
  const end = info.data + info.size;
  if (end > b.length) return null;
  let scale = 1_000_000; // ns per tick, when Info doesn't say
  for (at = info.data; at < end; ) {
    const h = header(b, at);
    if (!h || h.size === null || h.data + h.size > end) return null;
    if (h.id === ID_DURATION) return null;
    if (h.id === ID_SCALE) {
      scale = 0;
      for (let i = 0; i < h.size; i++) scale = scale * 256 + b[h.data + i];
    }
    at = h.data + h.size;
  }
  if (!(scale > 0) || !(ms > 0)) return null;
  const duration = new Uint8Array(11);
  duration.set([0x44, 0x89, 0x88]);
  new DataView(duration.buffer).setFloat64(3, (ms * 1e6) / scale);
  const infoSize = sizeBytes(info.size + duration.length, info.sizeLen);
  if (!infoSize) return null;
  let segSize = b.subarray(seg.sizeAt, seg.data);
  if (seg.size !== null) {
    segSize = sizeBytes(seg.size + duration.length, seg.sizeLen);
    if (!segSize) return null;
  }
  const out = new Uint8Array(end + duration.length);
  out.set(b.subarray(0, end));
  out.set(segSize, seg.sizeAt);
  out.set(infoSize, info.sizeAt);
  out.set(duration, end);
  return { bytes: out, upTo: end };
}

/** A recorded video Blob that says how long it is (WebM; others are returned as they are). */
export async function withDuration(blob, ms) {
  if (!/webm/i.test(blob.type)) return blob;
  try {
    const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
    const fixed = webmWithDuration(head, ms);
    return fixed ? new Blob([fixed.bytes, blob.slice(fixed.upTo)], { type: blob.type }) : blob;
  } catch {
    return blob;
  }
}
