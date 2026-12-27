// What a script may ask for with llRequestPermissions (the bits of a
// ScriptQuestion's Questions), in the words the desktop viewer uses.

export const PERMISSION_DEBIT = 0x2;

const PERMISSIONS = [
  [0x2, "take Linden dollars (L$) from you"],
  [0x4, "act on your control inputs"],
  [0x8, "remap your control inputs"],
  [0x10, "animate your avatar"],
  [0x20, "attach to your avatar"],
  [0x40, "release ownership and become public"],
  [0x80, "link and delink from other objects"],
  [0x100, "add and remove joints with other objects"],
  [0x200, "change its permissions"],
  [0x400, "track your camera"],
  [0x800, "control your camera"],
  [0x1000, "teleport you"],
  [0x2000, "act for the experience without asking again"],
  [0x4000, "change your estate's access lists"],
  [0x8000, "change your default animations"],
  [0x10000, "return objects on your behalf"],
];

/** The permissions in a Questions bitmask, as phrases ("animate your avatar", …). */
export function permissionNames(questions) {
  const q = Number(questions) >>> 0;
  const names = PERMISSIONS.filter(([bit]) => q & bit).map(([, text]) => text);
  let known = 0;
  for (const [bit] of PERMISSIONS) known |= bit;
  const rest = (q & ~known) >>> 0;
  if (rest) names.push(`something this viewer does not know (0x${rest.toString(16)})`);
  return names;
}
