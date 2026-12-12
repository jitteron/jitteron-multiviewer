// SLURLs: the links Second Life uses for places, such as
//   http://maps.secondlife.com/secondlife/Region%20Name/128/64/25
//   secondlife://Region Name/128/64/25   secondlife:///app/teleport/Region/128/64/25
// Coordinates are region-local metres; the ones left out default to the region's centre.

const NUM = String.raw`(\d+(?:\.\d+)?)`;
const SLURL_RE = new RegExp(
  String.raw`(?:https?:\/\/(?:maps\.secondlife\.com|slurl\.com)\/secondlife\/|secondlife:\/\/\/?(?:app\/(?:teleport|region|worldmap)\/)?)` +
    // the region: with spaces (as people type "secondlife://Da Boom/1/2/3") only when coordinates follow
    String.raw`(?:([^\/\s?#<>"'](?:[^\/?#<>"'\n]*[^\/\s?#<>"'])?)(?=\/\d)|([^\/\s?#<>"']+))` +
    String.raw`(?:\/${NUM})?(?:\/${NUM})?(?:\/${NUM})?\/?`,
  "gi",
);

function fromMatch(m) {
  const raw = m[1] ?? m[2];
  let region;
  try {
    region = decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    region = raw;
  }
  region = region.trim();
  if (!region) return null;
  return { region, x: Number(m[3] ?? 128), y: Number(m[4] ?? 128), z: Number(m[5] ?? 30) };
}

/** The place an SLURL points to, or null if the text holds none. */
export function parseSlurl(text) {
  SLURL_RE.lastIndex = 0;
  const m = SLURL_RE.exec(String(text || ""));
  return m ? fromMatch(m) : null;
}

/** Every SLURL in a text: { start, end, text, place }. */
export function findSlurls(text) {
  const s = String(text || "");
  const out = [];
  SLURL_RE.lastIndex = 0;
  let m;
  while ((m = SLURL_RE.exec(s))) {
    const place = fromMatch(m);
    if (place) out.push({ start: m.index, end: m.index + m[0].length, text: m[0], place });
  }
  return out;
}

/** The SLURL for a region and local position. */
export function makeSlurl(region, x = 128, y = 128, z = 30) {
  const r = (v) => Math.round(Number(v) || 0);
  return `http://maps.secondlife.com/secondlife/${encodeURIComponent(region)}/${r(x)}/${r(y)}/${r(z)}`;
}
