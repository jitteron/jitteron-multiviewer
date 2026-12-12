// Parsers for the system avatar data:
//   avatar_skeleton.xml  bone hierarchy (positions, pivots, support level, aliases)
//   *.llm                "Linden Binary Mesh" base meshes with per-vertex joint weights
//   .anim                keyframe animations (quantized rotation/position curves)

// Texture-entry slots of the six classic bakes and their appearance-service names
export const BAKES = [
  { slot: 8, name: "head" },
  { slot: 9, name: "upper" },
  { slot: 10, name: "lower" },
  { slot: 11, name: "eyes" },
  { slot: 19, name: "skirt" },
  { slot: 20, name: "hair" },
  // Bakes on Mesh extended bakes (no system mesh uses these)
  { slot: 40, name: "leftarm" },
  { slot: 41, name: "leftleg" },
  { slot: 42, name: "aux1" },
  { slot: 43, name: "aux2" },
  { slot: 44, name: "aux3" },
];

// Bakes on Mesh: a face textured with one of these placeholder IDs shows the
// wearer's corresponding bake instead.
export const BOM_TEXTURES = {
  "5a9f4a74-30f2-821c-b88d-70499d3e7183": "head",
  "ae2de45c-d252-50b8-5c6e-19f39ce79317": "upper",
  "24daea5f-0539-cfcf-047f-fbc40b2786ba": "lower",
  "52cc6bb6-2ee5-e632-d3ad-50197b1dcb8a": "eyes",
  "43529ce8-7faa-ad92-165a-bc4078371687": "skirt",
  "09aac1fb-6bce-0bee-7d44-caac6dbb6c63": "hair",
  "ff62763f-d60a-9855-890b-0c96f8f8cd98": "leftarm",
  "8e915e25-31d1-cc95-ae08-d58a47488251": "leftleg",
  "9742065b-19b5-297c-858a-29711d539043": "aux1",
  "03642e83-2bd1-4eb9-34b4-4c47ed586d2d": "aux2",
  "edd51b77-fc10-ce7a-4b3d-011dfc349e4f": "aux3",
};
export const NO_BAKE = new Set([
  "00000000-0000-0000-0000-000000000000",
  "c228d1cf-4b5d-4ba8-84f4-899a0796aa97", // default avatar texture
  "3a367d1c-bef1-6d43-7595-e88c1e3aadb3", // IMG_INVISIBLE (see below)
]);
// A bake set to this texture hides the body part (an alpha layer hides it
// whole, e.g. the system eyes and hair under a mesh head)
export const IMG_INVISIBLE = "3a367d1c-bef1-6d43-7595-e88c1e3aadb3";

// ---------------------------------------------------------------------------
// Skeleton
// ---------------------------------------------------------------------------
const vec3 = (s, d = [0, 0, 0]) => (s ? s.trim().split(/\s+/).map(Number) : d);

/**
 * Returns { root, bones: Map(name -> bone), aliases: Map(alias -> name) }
 * bone = { name, pos, rot, scale, pivot, support: "base"|"extended", parent, children }
 */
export function parseSkeleton(xml) {
  const bones = new Map();
  const aliases = new Map();
  // The viewer creates an "mRoot" joint in code above mPelvis; skin weights count it.
  const root = { name: "mRoot", pos: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0], support: "base", parent: null, children: [] };
  bones.set("mRoot", root);
  const stack = [root];
  const re = /<(\/?)(bone|collision_volume)\b([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(xml))) {
    const [, close, tag, attrText, selfClose] = m;
    if (tag === "collision_volume") {
      // Collision volumes are leaf joints; mesh bodies are often rigged to them
      // and avatar physics / body-shape volume morphs move and scale them.
      if (close) continue;
      const a = {};
      for (const x of attrText.matchAll(/([a-z_]+)\s*=\s*"([^"]*)"/g)) a[x[1]] = x[2];
      const parent = stack[stack.length - 1];
      const vol = { name: a.name, pos: vec3(a.pos), rot: vec3(a.rot), scale: vec3(a.scale, [1, 1, 1]), pivot: vec3(a.pos), support: a.support || "base", volume: true, parent, children: [] };
      parent.children.push(vol);
      bones.set(vol.name, vol);
      continue;
    }
    if (tag !== "bone") continue;
    if (close) {
      stack.pop();
      continue;
    }
    const a = {};
    for (const x of attrText.matchAll(/([a-z_]+)\s*=\s*"([^"]*)"/g)) a[x[1]] = x[2];
    const bone = {
      name: a.name,
      pos: vec3(a.pos),
      rot: vec3(a.rot),
      scale: vec3(a.scale, [1, 1, 1]),
      pivot: vec3(a.pivot, vec3(a.pos)),
      support: a.support || "base",
      parent: stack[stack.length - 1],
      children: [],
    };
    bone.parent.children.push(bone);
    bones.set(bone.name, bone);
    for (const al of (a.aliases || "").split(/\s+/).filter(Boolean)) aliases.set(al, bone.name);
    if (!selfClose) stack.push(bone);
  }
  return { root, bones, aliases };
}

/** Nearest ancestor-or-self that belongs to the base (non-extended) skeleton. */
export function baseAncestor(bone) {
  let b = bone;
  while (b && b.support !== "base") b = b.parent;
  return b || bone;
}

/** Sum of the pivots of base-skeleton joints from the root down to `bone` (rest position in skin space). */
export function skinOffset(bone) {
  const out = [0, 0, 0];
  for (let b = bone; b; b = b.parent) {
    if (b.support === "base") {
      out[0] += b.pivot[0];
      out[1] += b.pivot[1];
      out[2] += b.pivot[2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// LLM meshes
// ---------------------------------------------------------------------------
const LLM_HEADER = "Linden Binary Mesh 1.0";

export function parseLLM(buffer) {
  const b = new Uint8Array(buffer);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const header = new TextDecoder().decode(b.subarray(0, LLM_HEADER.length));
  if (header !== LLM_HEADER) throw new Error("not a Linden binary mesh");
  let p = 24;
  const u8 = () => b[p++];
  const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const floats = (n) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = dv.getFloat32(p + i * 4, true);
    p += n * 4;
    return out;
  };
  const hasWeights = u8() > 0;
  const hasDetail = u8() > 0;
  const position = [f32(), f32(), f32()];
  const rotationAngles = [f32(), f32(), f32()];
  u8(); // rotation order (always 0)
  const scale = [f32(), f32(), f32()];
  const numVertices = u16();
  const coords = floats(numVertices * 3);
  const normals = floats(numVertices * 3);
  floats(numVertices * 3); // binormals
  const texCoords = floats(numVertices * 2);
  if (hasDetail) floats(numVertices * 2);
  const weights = hasWeights ? floats(numVertices) : null;
  const numFaces = u16();
  const faces = new Uint16Array(numFaces * 3);
  for (let i = 0; i < numFaces * 3; i++) faces[i] = u16();
  const jointNames = [];
  if (hasWeights) {
    const n = u16();
    for (let i = 0; i < n; i++) {
      const raw = b.subarray(p, p + 64);
      let end = raw.indexOf(0);
      if (end < 0) end = 64;
      jointNames.push(new TextDecoder().decode(raw.subarray(0, end)));
      p += 64;
    }
  }
  // Morph targets: 64-byte name, then per affected vertex an index, position
  // delta, normal delta, binormal delta and UV; terminated by "End Morphs".
  const morphs = new Map();
  const dec = new TextDecoder();
  while (p + 64 <= b.length) {
    const raw = b.subarray(p, p + 64);
    let end = raw.indexOf(0);
    if (end < 0) end = 64;
    const name = dec.decode(raw.subarray(0, end));
    p += 64;
    if (name === "End Morphs") break;
    const n = dv.getInt32(p, true);
    p += 4;
    if (n < 0 || p + n * 48 > b.length) break;
    const indices = new Uint32Array(n);
    const dCoords = new Float32Array(n * 3);
    const dNormals = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) {
      indices[v] = dv.getUint32(p, true);
      for (let k = 0; k < 3; k++) dCoords[v * 3 + k] = dv.getFloat32(p + 4 + k * 4, true);
      for (let k = 0; k < 3; k++) dNormals[v * 3 + k] = dv.getFloat32(p + 16 + k * 4, true);
      p += 48; // index + coords + normal + binormal + uv
    }
    morphs.set(name, { indices, coords: dCoords, normals: dNormals });
  }
  // (vertex remaps for shared seams follow; not needed for rendering)
  return { hasWeights, position, rotationAngles, scale, numVertices, coords, normals, texCoords, weights, faces, jointNames, morphs };
}

/**
 * The weight of a system-mesh vertex is "index.fraction": it blends between
 * entry `index` and `index + 1` of the mesh's joint render list. That list is
 * built by walking the skeleton depth-first; each skin joint is preceded by
 * its base-skeleton parent unless that parent is already the previous entry.
 * Returns [{ bone, inverse: [x, y, z] }] where `inverse` is -skinOffset.
 */
export function jointRenderList(skeleton, jointNames) {
  const skin = new Set(jointNames);
  const list = [];
  const visit = (bone) => {
    if (bone.volume) return;
    if (skin.has(bone.name)) {
      const anc = bone.parent ? baseAncestor(bone.parent) : null;
      if (anc && !(list.length && list[list.length - 1].bone === anc)) {
        list.push({ bone: anc, inverse: skinOffset(anc).map((v) => -v) });
      }
      list.push({ bone, inverse: skinOffset(bone).map((v) => -v) });
    }
    for (const c of bone.children) visit(c);
  };
  visit(skeleton.root);
  return list;
}

// ---------------------------------------------------------------------------
// Keyframe animations (.anim)
// ---------------------------------------------------------------------------
const MAX_PELVIS_OFFSET = 5;

export function parseAnim(buffer) {
  const b = new Uint8Array(buffer);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const s32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const str = () => {
    let e = p;
    while (e < b.length && b[e] !== 0) e++;
    const s = new TextDecoder().decode(b.subarray(p, e));
    p = e + 1;
    return s;
  };
  const version = u16();
  const subVersion = u16();
  const old = version === 0 && subVersion === 1;
  if (!old && !(version === 1 && subVersion === 0)) throw new Error(`unsupported anim version ${version}.${subVersion}`);
  const anim = {
    priority: s32(),
    duration: f32(),
    emote: str(),
    loopIn: f32(),
    loopOut: f32(),
    loop: s32() !== 0,
    easeIn: f32(),
    easeOut: f32(),
    handPose: u32(),
    joints: [],
  };
  const q = (v, lo, hi) => (v / 65535) * (hi - lo) + lo;
  const dur = anim.duration;
  const numJoints = u32();
  for (let j = 0; j < numJoints; j++) {
    const joint = { name: str(), priority: s32(), rot: [], pos: [] };
    const nRot = s32();
    for (let k = 0; k < nRot; k++) {
      let t, x, y, z;
      if (old) {
        t = f32();
        // old format: euler angles in radians (XYZ)
        const ax = f32(), ay = f32(), az = f32();
        const cx = Math.cos(ax / 2), sx = Math.sin(ax / 2), cy = Math.cos(ay / 2), sy = Math.sin(ay / 2), cz = Math.cos(az / 2), sz = Math.sin(az / 2);
        joint.rot.push({ t, q: [sx * cy * cz - cx * sy * sz, cx * sy * cz + sx * cy * sz, cx * cy * sz - sx * sy * cz, cx * cy * cz + sx * sy * sz] });
        continue;
      }
      t = q(u16(), 0, dur);
      x = q(u16(), -1, 1);
      y = q(u16(), -1, 1);
      z = q(u16(), -1, 1);
      const w2 = 1 - (x * x + y * y + z * z);
      joint.rot.push({ t, q: [x, y, z, w2 > 0 ? Math.sqrt(w2) : 0] });
    }
    const nPos = s32();
    for (let k = 0; k < nPos; k++) {
      if (old) {
        joint.pos.push({ t: f32(), v: [f32(), f32(), f32()] });
        continue;
      }
      const t = q(u16(), 0, dur);
      joint.pos.push({ t, v: [q(u16(), -MAX_PELVIS_OFFSET, MAX_PELVIS_OFFSET), q(u16(), -MAX_PELVIS_OFFSET, MAX_PELVIS_OFFSET), q(u16(), -MAX_PELVIS_OFFSET, MAX_PELVIS_OFFSET)] });
    }
    anim.joints.push(joint);
  }
  return anim;
}
