// A sound for upload through the MCP interface (uploads.js, type "sound").
// Second Life keeps sounds as Ogg Vorbis: one channel, 44.1 kHz, at most 30
// seconds. A file that is that already goes up as it is; anything else the
// page can read (WAV always; MP3, FLAC, AAC, other Ogg where the browser
// decodes them) is mixed to one channel, brought to 44.1 kHz and encoded, as
// the desktop viewer does with a WAV.

export const SOUND_RATE = 44100;
export const MAX_SOUND_SECONDS = 30;
const QUALITY = 4; // Vorbis VBR quality, about 80 kbit/s for one channel

const fail = (m) => {
  throw new Error(m);
};
const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));
const round2 = (v) => Math.round(v * 100) / 100;

/** What kind of audio file the bytes are, by how they start: wav, ogg, flac, mp3, mp4, or null. */
export function soundFormat(b) {
  if (!b || b.length < 12) return null;
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE") return "wav";
  if (ascii(b, 0, 4) === "OggS") return "ogg";
  if (ascii(b, 0, 4) === "fLaC") return "flac";
  if (ascii(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "mp3";
  if (ascii(b, 4, 4) === "ftyp") return "mp4";
  return null;
}

/**
 * An Ogg Vorbis file's channels, sample rate and length (from the last page's
 * sample count): { channels, rate, samples, duration }, or null when the
 * bytes are not Ogg Vorbis (Ogg Opus, say).
 */
export function oggVorbisInfo(b) {
  if (!b || b.length < 58 || ascii(b, 0, 4) !== "OggS") return null;
  const at = 27 + b[26]; // the first packet: the identification header
  if (at + 16 > b.length || b[at] !== 1 || ascii(b, at + 1, 6) !== "vorbis") return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const channels = b[at + 11];
  const rate = v.getUint32(at + 12, true);
  if (!channels || !rate) return null;
  // the last page says how many samples there are in all
  let samples = 0;
  for (let i = b.length - 27; i >= 0; i--) {
    if (b[i] !== 0x4f || b[i + 1] !== 0x67 || b[i + 2] !== 0x67 || b[i + 3] !== 0x53) continue;
    const g = v.getBigInt64(i + 6, true);
    if (g < 0n) continue; // a page on which no packet ends
    samples = Number(g);
    break;
  }
  return { channels, rate, samples, duration: samples / rate };
}

/** A WAV file's samples: { channels: [Float32Array], rate }. PCM of 8 to 32 bits, or 32 / 64 bit float. */
export function decodeWav(b) {
  if (soundFormat(b) !== "wav") fail("Not a WAV file.");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let fmt = null, data = null;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = ascii(b, at, 4);
    const size = v.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && size >= 16) {
      fmt = { tag: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), block: v.getUint16(body + 12, true), bits: v.getUint16(body + 14, true) };
      // WAVE_FORMAT_EXTENSIBLE: the real format is the start of the sub-format id
      if (fmt.tag === 0xfffe && size >= 26) fmt.tag = v.getUint16(body + 24, true);
    } else if (id === "data") {
      data = { at: body, size: Math.min(size, b.length - body) };
      break;
    }
    at = body + size + (size & 1);
  }
  if (!fmt || !data) fail("The WAV file has no format or no sound data.");
  const { tag, channels: n, rate, bits } = fmt;
  if (tag !== 1 && tag !== 3) fail("The WAV file is compressed (not PCM): save it as 16-bit PCM.");
  if (!(n >= 1 && n <= 8) || !(rate >= 4000 && rate <= 384000)) fail(`The WAV file has ${n} channels at ${rate} Hz, which is not something to read.`);
  const bytes = bits / 8;
  if (!(tag === 1 ? [1, 2, 3, 4] : [4, 8]).includes(bytes)) fail(`The WAV file has ${bits}-bit samples, which is not something to read.`);
  const frame = fmt.block >= bytes * n ? fmt.block : bytes * n;
  const frames = Math.floor(data.size / frame);
  const out = Array.from({ length: n }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < n; c++) {
      const p = data.at + i * frame + c * bytes;
      let s;
      if (tag === 3) s = bytes === 4 ? v.getFloat32(p, true) : v.getFloat64(p, true);
      else if (bytes === 1) s = (b[p] - 128) / 128;
      else if (bytes === 2) s = v.getInt16(p, true) / 32768;
      else if (bytes === 3) s = ((b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) << 8 >> 8) / 8388608;
      else s = v.getInt32(p, true) / 2147483648;
      out[c][i] = s;
    }
  }
  return { channels: out, rate };
}

/** Channels mixed to one. */
export function mixToMono(channels) {
  if (channels.length === 1) return channels[0];
  const out = new Float32Array(channels[0].length);
  for (const ch of channels) for (let i = 0; i < out.length; i++) out[i] += ch[i];
  for (let i = 0; i < out.length; i++) out[i] /= channels.length;
  return out;
}

/**
 * One channel brought to another sample rate. Going down, the sound is
 * smoothed first (a moving average over the samples that become one), so
 * what the lower rate can't carry doesn't fold back as noise.
 */
export function resample(pcm, from, to) {
  if (from === to) return pcm;
  let src = pcm;
  const step = from / to;
  if (step > 1) {
    const w = Math.max(1, Math.round(step));
    src = new Float32Array(pcm.length);
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      sum += pcm[i];
      if (i >= w) sum -= pcm[i - w];
      src[i] = sum / Math.min(i + 1, w);
    }
  }
  const n = Math.max(1, Math.round(pcm.length / step));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const a = src[Math.min(j, src.length - 1)], c = src[Math.min(j + 1, src.length - 1)];
    out[i] = a + (c - a) * (x - j);
  }
  return out;
}

/** The browser's decoder, for what this file can't read itself (MP3, FLAC, AAC, Ogg): { channels, rate }, or null without one. */
async function decodeWithBrowser(bytes) {
  const AC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!AC) return null;
  const ctx = new AC(1, 1, SOUND_RATE);
  // the context's rate is what the decoder resamples to, with a better filter than ours
  const buf = await ctx.decodeAudioData(bytes.slice().buffer);
  return { channels: Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c)), rate: buf.sampleRate };
}

let encoderPromise = null;
/** One channel of 44.1 kHz samples as an Ogg Vorbis file. */
export async function encodeVorbis(pcm, rate = SOUND_RATE) {
  encoderPromise ||= import("wasm-media-encoders").then((m) => m.createOggEncoder()).catch((e) => {
    encoderPromise = null;
    throw e;
  });
  const enc = await encoderPromise;
  enc.configure({ sampleRate: rate, channels: 1, vbrQuality: QUALITY });
  const parts = [];
  let size = 0;
  const keep = (chunk) => {
    parts.push(chunk.slice()); // the encoder owns what it returns
    size += chunk.length;
  };
  const BLOCK = rate * 2;
  for (let at = 0; at < pcm.length; at += BLOCK) keep(enc.encode([pcm.subarray(at, at + BLOCK)]));
  keep(enc.finalize());
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
}

/**
 * Audio file bytes as a Second Life sound: { bytes (Ogg Vorbis, one channel,
 * 44.1 kHz), duration, converted, original: { format, channels, rate,
 * duration }, trimmed? }. `trim` cuts a longer sound to the first 30 seconds
 * (else it is refused).
 * @param decode  for tests: bytes -> { channels, rate } | null, in place of the browser's decoder
 * @param encode  for tests: (pcm, rate) -> bytes
 */
export async function toSound(data, { trim = false } = {}, { decode = decodeWithBrowser, encode = encodeVorbis } = {}) {
  const format = soundFormat(data);
  const ogg = format === "ogg" ? oggVorbisInfo(data) : null;
  const tooLong = (s) => `The sound is ${round2(s)} seconds long; Second Life takes at most ${MAX_SOUND_SECONDS}. Shorten it, or pass options.trim: true to keep the first ${MAX_SOUND_SECONDS} seconds.`;
  // already what the grid keeps: sent as it is
  if (ogg && ogg.channels === 1 && ogg.rate === SOUND_RATE && ogg.samples > 0 && ogg.duration <= MAX_SOUND_SECONDS) {
    return { bytes: data, duration: round2(ogg.duration), converted: false, original: { format: "ogg vorbis", channels: 1, rate: SOUND_RATE, duration: round2(ogg.duration) } };
  }
  let pcm = null;
  if (format === "wav") pcm = decodeWav(data);
  else {
    try {
      pcm = await decode(data);
    } catch (e) {
      fail(`The file could not be read as audio${format ? ` (${format})` : ""}: ${e?.message || e}. Send a WAV file (PCM), or Ogg Vorbis with one channel at 44.1 kHz.`);
    }
    if (!pcm) fail(`This viewer can't decode ${format ? `${format} audio` : "this file"} here. Send a WAV file (PCM), or Ogg Vorbis with one channel at 44.1 kHz.`);
  }
  if (!pcm.channels.length || !pcm.channels[0].length) fail("The file has no sound in it.");
  // the browser's decoder gives every file at 44.1 kHz: the file's own rate is known for WAV and Ogg Vorbis only
  const rate = ogg?.rate ?? (format === "wav" ? pcm.rate : null);
  const original = { format: ogg ? "ogg vorbis" : format || "audio", channels: ogg?.channels ?? pcm.channels.length, ...(rate ? { rate } : {}), duration: round2(pcm.channels[0].length / pcm.rate) };
  let mono = resample(mixToMono(pcm.channels), pcm.rate, SOUND_RATE);
  let trimmed = false;
  const max = MAX_SOUND_SECONDS * SOUND_RATE;
  if (mono.length > max) {
    if (!trim) fail(tooLong(mono.length / SOUND_RATE));
    mono = mono.subarray(0, max);
    trimmed = true;
  }
  const bytes = await encode(mono, SOUND_RATE);
  return { bytes, duration: round2(mono.length / SOUND_RATE), converted: true, original, ...(trimmed ? { trimmed: true } : {}) };
}
