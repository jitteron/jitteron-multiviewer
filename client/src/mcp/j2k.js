// Images as Second Life textures: any picture the browser can read (PNG, JPEG,
// WebP, GIF, BMP), scaled to power-of-two sides, encoded as a JPEG 2000
// codestream (.j2c), which is what the grid takes for a texture upload.
//
// The encoder is OpenJPEG compiled to WebAssembly (@cornerstonejs/codec-openjpeg),
// loaded the first time a texture is made.

export const MAX_SIDE = 2048;
export const MIN_SIDE = 4;

let encoderModule = null;

/** The OpenJPEG module. `load` is for tests (Node gives it the .wasm bytes). */
export function openjpeg(load) {
  encoderModule ||= (load ? load() : loadInBrowser()).catch((e) => {
    encoderModule = null;
    throw e;
  });
  return encoderModule;
}

async function loadInBrowser() {
  const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
    import("@cornerstonejs/codec-openjpeg/wasmjs"),
    import("@cornerstonejs/codec-openjpeg/wasm?url"),
  ]);
  return factory({ locateFile: () => wasmUrl, print() {}, printErr() {} });
}

/** The power of two nearest to n, within [MIN_SIDE, max]. */
export function powerOfTwo(n, max = MAX_SIDE) {
  const p = 2 ** Math.round(Math.log2(Math.max(1, n)));
  return Math.max(MIN_SIDE, Math.min(max, p));
}

/**
 * The size a picture becomes: each side the nearest power of two, at most
 * `max`. Very long thin pictures keep at most 8:1, as the grid's viewers do.
 */
export function textureSize(width, height, max = MAX_SIDE) {
  max = powerOfTwo(Math.min(MAX_SIDE, Math.max(MIN_SIDE, max || MAX_SIDE)), MAX_SIDE);
  let w = powerOfTwo(width, max);
  let h = powerOfTwo(height, max);
  while (w / h > 8) w /= 2;
  while (h / w > 8) h /= 2;
  return { width: w, height: h };
}

/** True when every pixel of RGBA data is fully opaque. */
export function isOpaque(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return false;
  return true;
}

/**
 * RGBA pixels -> a JPEG 2000 codestream. Opaque pictures are stored as RGB.
 * `lossless` keeps every pixel (larger; for small pictures and sharp edges).
 */
export async function encodeJ2C(rgba, width, height, { lossless = false, load } = {}) {
  if (rgba.length !== width * height * 4) throw new Error("the pixels are not width × height × RGBA");
  const m = await openjpeg(load);
  const comps = isOpaque(rgba) ? 3 : 4;
  const enc = new m.J2KEncoder();
  try {
    const buf = enc.getDecodedBuffer({ width, height, bitsPerSample: 8, componentCount: comps, isSigned: false });
    if (comps === 4) buf.set(rgba);
    else for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) (buf[j] = rgba[i]), (buf[j + 1] = rgba[i + 1]), (buf[j + 2] = rgba[i + 2]);
    // resolution levels: the grid's viewers fetch smaller ones first
    enc.setDecompositions(Math.max(0, Math.min(5, Math.floor(Math.log2(Math.min(width, height))) - 2)));
    enc.setQuality(!!lossless, 0);
    enc.encode();
    return { bytes: new Uint8Array(enc.getEncodedBuffer()), components: comps };
  } finally {
    enc.delete?.();
  }
}

/** What kind of picture the bytes are, by their first bytes; null if none the page reads. */
export function sniffImage(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  const s = String.fromCharCode(...b.subarray(0, 12));
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** True when the bytes are already a JPEG 2000 codestream (or a .jp2 file). */
export function isJ2K(b) {
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0x4f && b[2] === 0xff && b[3] === 0x51) return "j2c";
  if (b.length >= 12 && b[4] === 0x6a && b[5] === 0x50 && b[6] === 0x20 && b[7] === 0x20) return "jp2";
  return null;
}

/**
 * A picture's bytes -> { bytes (j2c), width, height, original: {width, height}, alpha }.
 * In the page: the browser decodes and scales the picture.
 */
export async function imageToTexture(data, { maxSize = 1024, lossless = false } = {}) {
  const type = sniffImage(data);
  if (!type) {
    if (isJ2K(data)) throw new Error("This is already JPEG 2000. Send the picture as PNG or JPEG instead: it is scaled and encoded here.");
    throw new Error("A texture is a picture: PNG, JPEG, WebP, GIF or BMP.");
  }
  let bmp;
  try {
    bmp = await createImageBitmap(new Blob([data], { type }), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  } catch (e) {
    throw new Error(`The picture could not be read (${e.message || "not a valid image"}).`);
  }
  const original = { width: bmp.width, height: bmp.height };
  const { width, height } = textureSize(bmp.width, bmp.height, maxSize);
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(width, height) : Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(bmp, 0, 0, width, height);
  bmp.close?.();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const { bytes, components } = await encodeJ2C(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height, { lossless });
  return { bytes, width, height, original, alpha: components === 4 };
}
