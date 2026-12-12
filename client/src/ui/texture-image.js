// Textures as images in windows: profile pictures, pick snapshots, previews.
import { NULL_UUID } from "../net/uuid.js";

/** A decoded texture entry (with pixels) drawn on a canvas. */
export function textureCanvas(te) {
  const c = document.createElement("canvas");
  c.width = te.width;
  c.height = te.height;
  const img = new ImageData(te.width, te.height);
  // pixels are stored bottom-up for GL; flip back for display
  const row = te.width * 4;
  for (let y = 0; y < te.height; y++) img.data.set(te.pixels.subarray((te.height - 1 - y) * row, (te.height - y) * row), y * row);
  c.getContext("2d").putImageData(img, 0, 0);
  return c;
}

/**
 * A box that shows texture `id` once it has loaded (or `empty` text when there
 * is none, or it fails). `assets` is the renderer's or the headless one.
 */
export function textureBox(assets, id, { className = "tex", empty = "No picture" } = {}) {
  const box = document.createElement("div");
  box.className = `${className} tex-box`;
  const say = (t) => {
    box.textContent = t;
    box.classList.add("empty");
  };
  if (!id || id === NULL_UUID || !assets) {
    say(empty);
    return box;
  }
  box.classList.add("loading");
  let shown = false;
  const show = (te) => {
    if (shown) return;
    box.classList.remove("loading");
    if (!te.pixels || te.state === "failed") return say(empty);
    shown = true;
    box.replaceChildren(textureCanvas(te));
  };
  const e = assets.texture(id, { keepPixels: true, priority: 0, onReady: show });
  if (e.state === "ready" && e.pixels) show(e);
  return box;
}
