// Stand-in avatar figure (used when an avatar has no rigged mesh body) and
// approximate attachment-point offsets relative to the pelvis, in metres.
// Avatar space: +X forward, +Y left, +Z up.
import * as THREE from "three/webgpu";

export const ATTACH_POINTS = {
  1: [0.0, 0, 0.36], // chest
  2: [0.0, 0, 0.78], // skull
  3: [-0.02, 0.17, 0.5], // left shoulder
  4: [-0.02, -0.17, 0.5], // right shoulder
  5: [0.02, 0.24, -0.1], // left hand
  6: [0.02, -0.24, -0.1], // right hand
  7: [0.05, 0.1, -0.98], // left foot
  8: [0.05, -0.1, -0.98], // right foot
  9: [-0.1, 0, 0.3], // spine
  10: [0, 0, 0], // pelvis
  11: [0.1, 0, 0.62], // mouth
  12: [0.1, 0, 0.58], // chin
  13: [0, 0.08, 0.68], // left ear
  14: [0, -0.08, 0.68], // right ear
  15: [0.09, 0.035, 0.7], // left eye
  16: [0.09, -0.035, 0.7], // right eye
  17: [0.12, 0, 0.66], // nose
  18: [-0.02, -0.22, 0.38], // right upper arm
  19: [0.0, -0.24, 0.12], // right forearm
  20: [-0.02, 0.22, 0.38], // left upper arm
  21: [0.0, 0.24, 0.12], // left forearm
  22: [0, -0.1, -0.05], // right hip
  23: [0, -0.1, -0.32], // right upper leg
  24: [0, -0.1, -0.68], // right lower leg
  25: [0, 0.1, -0.05], // left hip
  26: [0, 0.1, -0.32], // left upper leg
  27: [0, 0.1, -0.68], // left lower leg
  28: [0.1, 0, 0.12], // stomach
  29: [0.1, 0.08, 0.38], // left pec
  30: [0.1, -0.08, 0.38], // right pec
  39: [0, 0, 0.56], // neck
  40: [0, 0, 0], // avatar center
  41: [0.02, 0.24, -0.15], // left ring finger
  42: [0.02, -0.24, -0.15], // right ring finger
  43: [-0.12, 0, -0.05], // tail base
  44: [-0.4, 0, -0.1], // tail tip
  45: [-0.15, 0.12, 0.45], // left wing
  46: [-0.15, -0.12, 0.45], // right wing
  47: [0.08, 0, 0.6], // jaw
  48: [0, 0.09, 0.72], // alt left ear
  49: [0, -0.09, 0.72], // alt right ear
  50: [0.09, 0.035, 0.72], // alt left eye
  51: [0.09, -0.035, 0.72], // alt right eye
  52: [0.12, 0, 0.6], // tongue
  53: [0.08, 0, -0.1], // groin
  54: [0.05, 0.1, -0.98], // left hind foot
  55: [0.05, -0.1, -0.98], // right hind foot
};

export function isHudPoint(p) {
  return p >= 31 && p <= 38;
}

const skin = new THREE.MeshStandardMaterial({ color: 0xc9a88f, roughness: 0.8 });
const cloth = new THREE.MeshStandardMaterial({ color: 0x55657a, roughness: 0.9 });

/** A simple jointless humanoid, ~1.85m tall, pelvis at the origin. */
export function makeStandIn() {
  const g = new THREE.Group();
  const capsule = (r, len, mat, x, y, z, rx = 0) => {
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(r, len, 4, 10), mat);
    m.position.set(x, y, z);
    m.rotation.x = Math.PI / 2 + rx;
    g.add(m);
    return m;
  };
  // torso & head
  capsule(0.15, 0.4, cloth, 0, 0, 0.25);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), skin);
  head.position.set(0, 0, 0.7);
  head.scale.set(1, 0.9, 1.15);
  g.add(head);
  capsule(0.05, 0.06, skin, 0, 0, 0.56);
  // arms
  capsule(0.045, 0.5, cloth, 0, 0.22, 0.18);
  capsule(0.045, 0.5, cloth, 0, -0.22, 0.18);
  // legs
  capsule(0.07, 0.8, cloth, 0, 0.1, -0.5);
  capsule(0.07, 0.8, cloth, 0, -0.1, -0.5);
  // feet
  const foot = new THREE.BoxGeometry(0.22, 0.09, 0.07);
  for (const y of [0.1, -0.1]) {
    const f = new THREE.Mesh(foot, cloth);
    f.position.set(0.05, y, -0.96);
    g.add(f);
  }
  g.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.userData.standIn = true;
    }
  });
  return g;
}

/** Billboard label (name tags, hover text). */
export function makeLabel(lines, { color = "#ffffff", bg = "rgba(0,0,0,0.45)", scale = 1, onTop = false } = {}) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const font = 28;
  ctx.font = `600 ${font}px system-ui, sans-serif`;
  const width = Math.min(1024, Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width)) + 24));
  const height = lines.length * (font + 8) + 12;
  canvas.width = width;
  canvas.height = height;
  ctx.font = `600 ${font}px system-ui, sans-serif`;
  if (bg) {
    ctx.fillStyle = bg;
    roundRect(ctx, 0, 0, width, height, 10);
    ctx.fill();
  }
  ctx.fillStyle = color;
  if (!bg) {
    // no backing (hover text): a shadow keeps it readable against the sky and bright walls
    ctx.shadowColor = "rgba(0,0,0,0.9)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 1.5;
    ctx.shadowOffsetY = 1.5;
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  lines.forEach((l, i) => ctx.fillText(l, width / 2, 8 + i * (font + 8)));
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  // onTop: drawn over what is in front of it, as hover text is in the desktop viewers
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: !onTop, depthWrite: false, transparent: true, sizeAttenuation: false });
  const s = new THREE.Sprite(mat);
  // constant on-screen size (sizeAttenuation off): ~0.55 screen px per canvas px at 800px tall
  const k = 0.00075 * scale;
  s.scale.set(width * k, height * k, 1);
  s.renderOrder = onTop ? 20 : 10;
  s.userData.dispose = () => {
    tex.dispose();
    mat.dispose();
  };
  return s;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
