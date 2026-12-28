// Relief for the 3D map (ui/worldmap3d.js). The grid gives a picture of each
// region and nothing about its heights, so the land is guessed from the
// picture: water lies flat at sea level and land rises a little with how
// bright it is, smoothed so buildings don't become spikes. Regions the account
// is connected to have their real terrain, which is used where it has arrived.

/** Samples along one edge of a tile's height grid. */
export const GRID = 33;

/** A map tile pixel that shows water. */
export function isWater(r, g, b) {
  return b > r * 1.2 && b > g * 0.9;
}

/**
 * Guessed heights in metres over the sea for an n×n picture (RGBA, north row
 * first). Returns n×n heights, south row first, as the terrain has them.
 */
export function estimateHeights(rgba, n = GRID, gain = 1) {
  let h = new Float32Array(n * n);
  const water = new Uint8Array(n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const o = ((n - 1 - j) * n + i) * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      if (isWater(r, g, b)) water[j * n + i] = 1;
      else h[j * n + i] = 3 + (22 * (0.3 * r + 0.59 * g + 0.11 * b)) / 255;
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    const out = new Float32Array(n * n);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) sum += h[Math.max(0, Math.min(n - 1, j + dj)) * n + Math.max(0, Math.min(n - 1, i + di))];
        }
        out[j * n + i] = sum / 9;
      }
    }
    h = out;
  }
  for (let k = 0; k < h.length; k++) h[k] = water[k] ? 0 : Math.max(0.5, h[k]) * gain;
  return h;
}

/**
 * Lay a region's real terrain over guessed heights, where its patches have
 * arrived. Land under water is drawn at sea level. Returns true if any was used.
 */
export function applyTerrain(heights, heightmap, waterHeight, n = GRID) {
  if (!heightmap) return false;
  const s = heightmap.size;
  let used = false;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = (i * (s - 1)) / (n - 1), y = (j * (s - 1)) / (n - 1);
      if (!heightmap.has(Math.round(x), Math.round(y))) continue;
      heights[j * n + i] = Math.max(0, heightmap.sample(x, y) - waterHeight);
      used = true;
    }
  }
  return used;
}

/** Brightness of each sample from its slope, lit from the north-west (1 is flat ground). */
export function slopeShade(heights, n = GRID, cell = 8) {
  const out = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const h = heights[j * n + i];
      const hx = heights[j * n + Math.min(n - 1, i + 1)] - heights[j * n + Math.max(0, i - 1)];
      const hy = heights[Math.min(n - 1, j + 1) * n + i] - heights[Math.max(0, j - 1) * n + i];
      out[j * n + i] = h <= 0 ? 1 : Math.max(0.6, Math.min(1.3, 1 + ((hx - hy) / (2 * cell)) * 0.7));
    }
  }
  return out;
}

/** The map server's zoom level (1: a tile a region) for a view `metres` across, about ten tiles wide. */
export function tileLevel(metres) {
  return Math.max(1, Math.min(8, 1 + Math.ceil(Math.log2(Math.max(1, metres / 2560)))));
}
