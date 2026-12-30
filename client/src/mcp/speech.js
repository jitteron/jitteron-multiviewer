// Artificial speech for the MCP interface (tools.js: speech_create): a text
// spoken by one of xAI's Grok voices, as JitterOn Mix's Artificial Voice does
// it (jitteron-mix/src/artificial/: settings.rs, grok.rs, speech.rs), and made
// one channel of sound at 44.1 kHz, ready to become Second Life sounds.
//
// It needs an xAI API key: the account's own AI key, or the default one in
// the shared AI settings. xAI charges that key for what is spoken.
import { SOUND_RATE, decodeAudio, mixToMono, resample } from "./sound.js";
import { KIND, pieces as cutText, hasMarks } from "./speech-text.js";

/** Slowest and fastest rate in percent. Grok goes no further. */
export const RATE = [-30, 50];
/** Lowest and highest pitch, in semitones. */
export const PITCH = [-4, 4];
/** The speeds Grok can speak at. */
const SPEEDS = [0.7, 1.5];
/** The most text for one speech, in characters. */
export const MAX_TEXT = 6000;
/** Requests to make at the same time for the pieces of one text. */
const AT_ONCE = 4;
const TIMEOUT_MS = 120_000;
const FADE = Math.round((SOUND_RATE * 6) / 1000);

/**
 * Whether the speed varies. It changes at every "..." in the text: to the
 * second speed, back to the first, and so on. The two speeds are in percent
 * more or less than the rate.
 */
export const PACES = {
  steady: { name: "Steady", speeds: [0, 0] },
  slowFaster: { name: "Slow, then a little faster", speeds: [-20, 10] },
  fastSlower: { name: "Fast, then a little slower", speeds: [25, -10] },
};

export const DEFAULTS = { voice: "eve", rate: 0, pitch: 0, mood: 0.5, natural: true, pace: "steady" };

const SUGGESTED = ["eve", "ara", "leo", "rex", "luna", "orion", "iris", "atlas"];
const OTHERS = ["sal", "carina", "zagan", "helix", "altair", "zenith", "perseus", "helios", "lux", "kepler", "rigel", "cosmo", "celeste", "ursa", "sirius", "lumen", "castor", "naksh", "aurora", "liora"];

export class SpeechError extends Error {}
const fail = (m) => {
  throw new SpeechError(m);
};
const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
/** Halves away from zero, as Rust rounds. */
const round = (v) => Math.sign(v) * Math.round(Math.abs(v));

/**
 * How the voice should sound, from what a caller gave: { voice, rate, pitch,
 * mood, natural, pace }. What is left out is as usual; what makes no sense is
 * refused, with the reason.
 */
export function checkSettings(a = {}) {
  const out = { ...DEFAULTS };
  const number = (k, [lo, hi], what) => {
    if (a[k] === undefined || a[k] === null) return;
    const v = Number(a[k]);
    if (typeof a[k] === "boolean" || !Number.isFinite(v) || v < lo || v > hi) fail(`${k} is ${what}.`);
    out[k] = v;
  };
  if (a.voice !== undefined && a.voice !== null) {
    const v = String(a.voice).trim().toLowerCase();
    if (!v || v.length > 100 || !/^[a-z0-9_-]+$/.test(v)) fail("voice is the id of a voice, such as eve: speech_create without text lists them.");
    out.voice = v;
  }
  number("rate", RATE, `percent faster (or, below 0, slower): ${RATE[0]} to ${RATE[1]}`);
  number("pitch", PITCH, `semitones higher (or, below 0, lower): ${PITCH[0]} to ${PITCH[1]}`);
  number("mood", [0, 1], "0 (sad) to 1 (happy); 0.5 is neutral");
  out.rate = Math.round(out.rate);
  if (a.natural !== undefined && a.natural !== null) out.natural = !!a.natural;
  if (a.pace !== undefined && a.pace !== null) {
    if (!Object.hasOwn(PACES, a.pace)) fail(`pace is one of: ${Object.keys(PACES).join(", ")}.`);
    out.pace = a.pace;
  }
  return out;
}

/**
 * How fast Grok should speak, 1 being normal: at the first or the second
 * speed, which are the same when it is steady. The mood makes a small difference.
 */
export function speed(s, second = false) {
  const more = PACES[s.pace].speeds[second ? 1 : 0];
  const bias = (s.mood - 0.5) * 2;
  const nudge = bias < 0 ? 10 * bias : 8 * bias;
  return clamp((100 + round(s.rate + more + nudge)) / 100, SPEEDS);
}

/** How many times as high the voice should be. Grok cannot change that: its sound is played faster or slower. */
export function height(s) {
  return 2 ** (s.pitch / 12);
}

/**
 * The speed to ask Grok for, so that it is the one wanted after the pitch
 * was changed. At the far ends of both Grok cannot make up for all of it.
 */
export function askedSpeed(s, second = false) {
  return Math.round(clamp(speed(s, second) / height(s), SPEEDS) * 1000) / 1000;
}

/** All of it in a few words. */
export function describe(s) {
  const sign = (v) => (v > 0 ? `+${v}` : `${v}`);
  let out = s.voice[0].toUpperCase() + s.voice.slice(1);
  if (s.rate) out += `, rate ${sign(s.rate)}%`;
  if (s.pitch) out += `, pitch ${sign(s.pitch)}`;
  if (s.mood < 0.4) out += ", sad";
  else if (s.mood > 0.6) out += ", happy";
  if (s.pace === "slowFaster") out += ", slow then faster";
  if (s.pace === "fastSlower") out += ", fast then slower";
  if (!s.natural) out += ", without natural pauses";
  return out;
}

/**
 * What would be sent to the voice for a text: [{ text, speed }], one for
 * every stretch at one speed (one in all when the pace is steady). Empty
 * when there is nothing in the text to speak.
 */
export function spoken(text, settings, kind = KIND.say) {
  return cutText(text, kind, settings).pieces.map((p) => ({ text: p.text, speed: askedSpeed(settings, p.second) }));
}

// ---------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------
function voice(id, name, locale, gender) {
  id = String(id).trim().toLowerCase();
  return { id, name, locale, ...(gender ? { gender } : {}), ...(SUGGESTED.includes(id) ? { suggested: true } : {}) };
}

/** The voices known when this was written. */
export function knownVoices() {
  return [...SUGGESTED, ...OTHERS].map((id) => voice(id, id[0].toUpperCase() + id.slice(1), "en", ""));
}

const UNREACHABLE = "Grok cannot be reached. Is the viewer's computer online?";

async function request(ai, path, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await ai.fetch(`${ai.baseUrl}${path}`, { ...init, signal: controller.signal, headers: { Authorization: `Bearer ${ai.apiKey}`, ...init.headers } });
    if (res.ok) return { type: String(res.headers?.get?.("content-type") || "").toLowerCase(), bytes: new Uint8Array(await res.arrayBuffer()) };
  } catch {
    fail(controller.signal.aborted ? "Grok took too long to answer." : UNREACHABLE);
  } finally {
    clearTimeout(timer);
  }
  const body = await res.json().catch(() => ({}));
  const why = [body?.error?.message, body?.error, body?.detail, body?.message].find((v) => typeof v === "string" && v.trim());
  fail(why ? `Grok: ${why.trim()}` : `Grok turned the request away (${res.status}).`);
}

const json = (bytes) => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
};

/** The voices there are for this key, those to offer first at the top. Also tells whether the key is any good. */
export async function listVoices(ai) {
  const r = await request(ai, "/tts/voices", { method: "GET", headers: { Accept: "application/json" } }, 15_000);
  const text = (v, names) => names.map((n) => v?.[n]).find((x) => typeof x === "string" && x.trim());
  const voices = [];
  for (const v of Array.isArray(json(r.bytes).voices) ? json(r.bytes).voices : []) {
    const id = text(v, ["voice_id", "id"]);
    if (id) voices.push(voice(id, text(v, ["name"]) || id, text(v, ["language", "locale"]) || "en", text(v, ["gender"]) || ""));
  }
  if (!voices.length) return knownVoices();
  const place = (v) => (SUGGESTED.includes(v.id) ? SUGGESTED.indexOf(v.id) : SUGGESTED.length);
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return voices.sort((a, b) => place(a) - place(b) || order(a.locale, b.locale) || order(a.name.toLowerCase(), b.name.toLowerCase()));
}

/** Speak a text at one speed; gives MP3. */
async function speak(ai, text, voiceId, rate) {
  const body = {
    text,
    voice_id: voiceId,
    language: "auto",
    speed: rate,
    // Reads "$5" and the like out in full. Not where there are actions, which
    // are not to be read out; it is off by itself too.
    text_normalization: !hasMarks(text),
    output_format: { codec: "mp3", sample_rate: 24000, bit_rate: 128000 },
  };
  const r = await request(ai, "/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, TIMEOUT_MS);
  let mp3 = r.bytes;
  if (r.type.includes("json")) {
    const b = json(r.bytes);
    try {
      mp3 = Uint8Array.from(atob(String(b.audio || b.audio_base64 || "")), (c) => c.charCodeAt(0));
    } catch {
      mp3 = new Uint8Array(0);
    }
  }
  if (!mp3.length) fail("Grok sent no sound.");
  return mp3;
}

// ---------------------------------------------------------------------------
// sound
// ---------------------------------------------------------------------------
/** Fade in and out over `n` samples, so that nothing clicks. */
export function fadeEdges(pcm, n = FADE) {
  const last = pcm.length - 1;
  for (let i = 0; i < Math.min(n, pcm.length >> 1); i++) {
    const gain = i / n;
    pcm[i] *= gain;
    pcm[last - i] *= gain;
  }
  return pcm;
}

/** MP3 bytes as one channel at 44.1 kHz, with the page's decoder. */
async function mp3ToPcm(bytes) {
  const d = await decodeAudio(bytes).catch(() => fail("The voice sent sound that cannot be played."));
  if (!d) fail("This viewer cannot decode the voice's sound here (it has no audio decoder).");
  if (!d.channels.length || !d.channels[0].length) fail("The voice sent sound that cannot be played.");
  return resample(mixToMono(d.channels), d.rate, SOUND_RATE);
}

// What was spoken last, so that asking again for the same (to split it, or
// under another name) does not pay xAI twice.
const recent = new Map();
const KEEP = 4;

/**
 * Speak a text: Float32Array, one channel at 44.1 kHz. Grok speaks a request
 * at one speed, so there is one request for each piece (spoken()), put
 * together here; the pitch is changed by playing the whole faster or slower.
 * @param ai      { apiKey, baseUrl, fetch(url, init) -> Response }
 * @param decode  for tests: MP3 bytes -> Float32Array at 44.1 kHz, in place of the page's decoder
 */
export async function createSpeech(parts, settings, ai, { decode = mp3ToPcm } = {}) {
  const key = JSON.stringify([ai.baseUrl, settings.voice, settings.pitch, parts]);
  const had = recent.get(key);
  if (had) return had.slice();
  const sounds = [];
  for (let at = 0; at < parts.length; at += AT_ONCE) {
    sounds.push(...(await Promise.all(parts.slice(at, at + AT_ONCE).map(async (p) => decode(await speak(ai, p.text, settings.voice, p.speed))))));
  }
  if (sounds.length > 1) sounds.forEach((s) => fadeEdges(s));
  let pcm = new Float32Array(sounds.reduce((n, s) => n + s.length, 0));
  let at = 0;
  for (const s of sounds) (pcm.set(s, at), (at += s.length));
  // as if it had been recorded at another rate
  if (settings.pitch) pcm = resample(pcm, Math.round(SOUND_RATE * height(settings)), SOUND_RATE);
  if (!pcm.length) fail("Grok sent no sound.");
  fadeEdges(pcm);
  recent.set(key, pcm);
  while (recent.size > KEEP) recent.delete(recent.keys().next().value);
  return pcm.slice();
}

/** Forget what was spoken (tests). */
export function forgetSpeech() {
  recent.clear();
}

/**
 * A sound cut into parts of at most `maxSeconds`, each cut where the sound is
 * quietest in the last third of what a part may hold: between words, where
 * there is such a place.
 */
export function cutAtPauses(pcm, maxSeconds, rate = SOUND_RATE) {
  const max = Math.floor(maxSeconds * rate);
  const frame = Math.max(1, Math.round(rate * 0.05));
  const parts = [];
  let at = 0;
  while (pcm.length - at > max) {
    const end = at + max;
    let best = end, low = Infinity;
    for (let i = end - Math.floor(max / 3); i + frame <= end; i += frame >> 1 || 1) {
      let e = 0;
      for (let j = i; j < i + frame; j++) e += pcm[j] * pcm[j];
      // (as late as it can be, when it is as quiet)
      if (e <= low) (low = e), (best = i + (frame >> 1));
    }
    parts.push(pcm.slice(at, best));
    at = best;
  }
  parts.push(pcm.slice(at));
  return parts;
}

/** One channel of samples as a 16-bit PCM WAV file. */
export function toWav(pcm, rate = SOUND_RATE) {
  const out = new Uint8Array(44 + pcm.length * 2);
  const v = new DataView(out.buffer);
  const text = (at, s) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, out.length - 8, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.round(clamp(pcm[i], [-1, 1]) * 32767), true);
  return out;
}
