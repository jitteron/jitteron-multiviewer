// The renderer's graphics options and their defaults, without three.js, so the
// interface can read them before (or without) loading the renderer.
export const SHADOWS = { NONE: 0, SUN: 1, PROJECTORS: 2 };

export const GFX_DEFAULTS = {
  transparentWater: true,
  pbr: true, // PBR (glTF) materials; off: every face draws its classic texture, and no PBR textures are fetched
  ambientOcclusion: false,
  ssr: false,
  mirrors: false,
  shadows: SHADOWS.NONE,
  localLights: 0, // 0: off; 32 is Firestorm's "full" local lighting (every light in range)
};
