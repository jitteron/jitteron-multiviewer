// Procedural prim geometry: sweeps a 2D profile (square, circle, triangle,
// half circle; with cut and hollow) along a path (line or circle; with twist,
// taper, shear, revolutions, radius offset, skew). Produces one geometry chunk
// per texture face, numbered the way the viewer numbers prim faces:
//   [top cap] [outer sides...] [hollow side] [bottom cap] [cut begin] [cut end]
// Coordinates are in the unit box (-0.5..0.5) and get scaled by the prim scale.
import { ShapeUtils, Vector2 } from "three";

const PROFILE_CIRCLE = 0x00;
const PROFILE_SQUARE = 0x01;
const PROFILE_ISOTRI = 0x02;
const PROFILE_EQUALTRI = 0x03;
const PROFILE_RIGHTTRI = 0x04;
const PROFILE_HALFCIRCLE = 0x05;

const HOLE_SAME = 0x00;
const HOLE_CIRCLE = 0x10;
const HOLE_SQUARE = 0x20;
const HOLE_TRIANGLE = 0x30;

const PATH_LINE = 0x10;
const PATH_CIRCLE = 0x20;
const PATH_CIRCLE2 = 0x30;
const PATH_TEST = 0x40;
const PATH_FLEXIBLE = 0x80;

// Polygon scale so the shape fills its bounding box (by total side count)
const FILL_SCALE = [1, 1, 1, 0.5, 0.707107, 0.53, 0.525, 0.5];

/**
 * Points on an n-gon from t=begin..end (t in [0,1] around the full shape).
 * Returns [{x, y, t}] including fractional end points.
 */
function ngon(sides, offset, angScale, begin, end) {
  const total = Math.round(sides / angScale);
  const scale = total < 8 ? FILL_SCALE[total] : 0.5;
  const step = 1 / sides;
  const pointAt = (k) => {
    const a = 2 * Math.PI * (k * step * angScale + offset);
    return { x: Math.cos(a) * scale, y: Math.sin(a) * scale };
  };
  const out = [];
  const lerpPt = (k, f) => {
    const a = pointAt(k), b = pointAt(k + 1);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
  };
  const kBegin = Math.floor(begin * sides + 1e-6);
  const fBegin = begin * sides - kBegin;
  out.push({ ...lerpPt(kBegin, fBegin), t: begin, corner: fBegin < 1e-4 });
  for (let k = kBegin + 1; k / sides < end - 1e-6; k++) out.push({ ...pointAt(k), t: k / sides, corner: true });
  const kEnd = Math.ceil(end * sides - 1e-6) - 1;
  const fEnd = end * sides - kEnd;
  out.push({ ...lerpPt(kEnd, fEnd), t: end, corner: fEnd > 0.9999 });
  return out;
}

function profileShape(curve) {
  switch (curve & 0x0f) {
    case PROFILE_SQUARE:
      return { sides: 4, offset: -0.375, angScale: 1, flat: true };
    case PROFILE_ISOTRI:
    case PROFILE_EQUALTRI:
    case PROFILE_RIGHTTRI:
      return { sides: 3, offset: 0, angScale: 1, flat: true };
    case PROFILE_HALFCIRCLE:
      return { sides: 12, offset: 0.5, angScale: 0.5, flat: false, half: true };
    case PROFILE_CIRCLE:
    default:
      return { sides: 24, offset: 0, angScale: 1, flat: false };
  }
}

function holeShape(curve, outer) {
  switch (curve & 0xf0) {
    case HOLE_CIRCLE:
      return { sides: outer.half ? 12 : 24, offset: outer.offset, angScale: outer.angScale, flat: false };
    case HOLE_SQUARE:
      return { sides: outer.half ? 2 : 4, offset: outer.offset, angScale: outer.angScale, flat: true };
    case HOLE_TRIANGLE:
      return { sides: outer.half ? 3 : 3, offset: outer.offset, angScale: outer.angScale, flat: true };
    case HOLE_SAME:
    default:
      return outer;
  }
}

/**
 * Build the profile: outer point list, optional hollow (inner) point list, and
 * the faces along the profile.
 */
function buildProfile(vp, detailScale) {
  let begin = vp.profileBegin;
  let end = vp.profileEnd;
  if (end - begin < 0.02) end = Math.min(1, begin + 0.02);
  const shape = profileShape(vp.profileCurve);
  const sides = shape.flat ? shape.sides : Math.max(6, Math.round(shape.sides * detailScale));
  const outer = ngon(sides, shape.offset, shape.angScale, begin, end);
  const isTri = (vp.profileCurve & 0x0f) >= PROFILE_ISOTRI && (vp.profileCurve & 0x0f) <= PROFILE_RIGHTTRI;
  let hollow = Math.min(0.99, vp.profileHollow || 0);
  if (isTri) hollow *= 0.5;
  const open = end - begin < 0.9999;

  // outer faces: one per polygon edge for flat shapes, one smooth face otherwise
  const outerFaces = [];
  if (shape.flat) {
    let cur = [outer[0]];
    for (let i = 1; i < outer.length; i++) {
      cur.push(outer[i]);
      if (outer[i].corner || i === outer.length - 1) {
        if (cur.length >= 2) outerFaces.push(cur);
        cur = [outer[i]];
      }
    }
  } else outerFaces.push(outer);

  let inner = null;
  if (hollow > 0) {
    const hs = holeShape(vp.profileCurve, shape);
    const hsides = hs.flat ? hs.sides : Math.max(6, Math.round(hs.sides * detailScale));
    // for flat-sided holes in round shapes keep the square-ish fill scale
    inner = ngon(hsides, hs.offset, hs.angScale, begin, end).map((p) => ({ x: p.x * hollow, y: p.y * hollow, t: p.t, corner: p.corner }));
    inner.flat = hs.flat;
  }
  return { outer, outerFaces, inner, open, flat: shape.flat, hollow, half: !!shape.half };
}

// ---------------------------------------------------------------------------
// Path
// ---------------------------------------------------------------------------
function quatAxis(ax, ay, az, angle) {
  const s = Math.sin(angle / 2);
  return [ax * s, ay * s, az * s, Math.cos(angle / 2)];
}
function quatMul(a, b) {
  // a * b (apply b first, then a)
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
function quatRotate(q, x, y, z) {
  const [qx, qy, qz, qw] = q;
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
}
const lerp = (a, b, t) => a + (b - a) * t;

function buildPath(vp, detailScale) {
  const curve = vp.pathCurve & 0xf0;
  const pts = [];
  let open = true;
  if (curve === PATH_CIRCLE || curve === PATH_CIRCLE2) {
    const rev = vp.pathRevolutions;
    const skew = vp.pathSkew;
    const holeX = vp.pathScaleX * (1 - Math.abs(skew));
    const holeY = vp.pathScaleY;
    let taperXBegin = 1, taperXEnd = 1 - vp.pathTaperX;
    let taperYBegin = 1, taperYEnd = 1 - vp.pathTaperY;
    if (taperXEnd > 1) { taperXBegin = 2 - taperXEnd; taperXEnd = 1; }
    if (taperYEnd > 1) { taperYBegin = 2 - taperYEnd; taperYEnd = 1; }
    const twistMag = Math.abs(vp.pathTwistBegin - vp.pathTwist);
    const sides = Math.max(4, Math.floor((24 * detailScale + twistMag * 3.5 * Math.max(0, detailScale - 0.5)) * rev));
    let rStart = (sides < 8 ? FILL_SCALE[sides] : 0.5) * (1 - holeY);
    let rEnd = rStart;
    if (vp.pathRadiusOffset < 0) rStart *= 1 + vp.pathRadiusOffset;
    else rEnd *= 1 - vp.pathRadiusOffset;
    open =
      vp.pathEnd - vp.pathBegin < 0.9999 ||
      Math.abs(skew) > 0.001 ||
      Math.abs(taperXEnd - taperXBegin) > 0.001 ||
      Math.abs(taperYEnd - taperYBegin) > 0.001 ||
      Math.abs(rEnd - rStart) > 0.001 ||
      vp.pathTwist !== vp.pathTwistBegin;
    const push = (t) => {
      const ang = 2 * Math.PI * rev * t;
      const r = lerp(rStart, rEnd, t);
      const s = Math.sin(ang) * r;
      const c = Math.cos(ang) * r;
      const twist = quatAxis(0, 0, 1, lerp(vp.pathTwistBegin, vp.pathTwist, t) * 2 * Math.PI - Math.PI);
      const qang = quatAxis(1, 0, 0, ang);
      pts.push({
        pos: [lerp(0, vp.pathShearX, s) + lerp(-skew, skew, t) * 0.5, c + lerp(0, vp.pathShearY, s), s],
        scale: [holeX * lerp(taperXBegin, taperXEnd, t), holeY * lerp(taperYBegin, taperYEnd, t)],
        rot: quatMul(qang, twist),
        t,
      });
    };
    const step = 1 / sides;
    let t = vp.pathBegin;
    push(t);
    t = Math.floor(t / step + 1e-6) * step + step;
    while (t < vp.pathEnd - 1e-6) {
      push(t);
      t += step;
    }
    push(vp.pathEnd);
  } else {
    // Line (also used for flexible and the rare test path)
    const twistDelta = Math.abs(vp.pathTwist - vp.pathTwistBegin);
    const steps = twistDelta > 0.001 ? Math.max(2, Math.ceil(twistDelta * 8 * detailScale)) : 1;
    const sx = vp.pathScaleX, sy = vp.pathScaleY;
    const beginScale = [sx > 1 ? 2 - sx : 1, sy > 1 ? 2 - sy : 1];
    const endScale = [sx > 1 ? 1 : sx, sy > 1 ? 1 : sy];
    for (let i = 0; i <= steps; i++) {
      const t = lerp(vp.pathBegin, vp.pathEnd, i / steps);
      pts.push({
        pos: [lerp(0, vp.pathShearX, t), lerp(0, vp.pathShearY, t), t - 0.5],
        scale: [lerp(beginScale[0], endScale[0], t), lerp(beginScale[1], endScale[1], t)],
        rot: quatAxis(0, 0, 1, lerp(Math.PI * vp.pathTwistBegin, Math.PI * vp.pathTwist, t)),
        t,
      });
    }
    open = true;
  }
  return { pts, open, curve };
}

// ---------------------------------------------------------------------------
// Face builders
// ---------------------------------------------------------------------------
class FaceBuilder {
  constructor() {
    this.pos = [];
    this.uv = [];
    this.idx = [];
  }
  vert(p, u, v) {
    this.pos.push(p[0], p[1], p[2]);
    this.uv.push(u, v);
    return this.pos.length / 3 - 1;
  }
  build() {
    return { positions: new Float32Array(this.pos), uvs: new Float32Array(this.uv), indices: this.idx.length > 65535 ? new Uint32Array(this.idx) : new Uint32Array(this.idx) };
  }
}

function transformRing(path, profilePts) {
  return path.pts.map((pp) => profilePts.map((p) => {
    const r = quatRotate(pp.rot, p.x * pp.scale[0], p.y * pp.scale[1], 0);
    return [r[0] + pp.pos[0], r[1] + pp.pos[1], r[2] + pp.pos[2]];
  }));
}

/** Side face: profile points (in order) swept along the path. */
function sweepFace(path, pts, { reverse = false } = {}) {
  const fb = new FaceBuilder();
  const rings = transformRing(path, pts);
  // u: arc length along profile segment, normalised 0..1
  const lens = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const total = lens[lens.length - 1] || 1;
  const n = pts.length;
  const base = [];
  for (let r = 0; r < rings.length; r++) {
    const v = path.pts[r].t;
    base.push(fb.pos.length / 3);
    for (let i = 0; i < n; i++) fb.vert(rings[r][i], lens[i] / total, v);
  }
  for (let r = 0; r < rings.length - 1; r++) {
    for (let i = 0; i < n - 1; i++) {
      const a = base[r] + i, b = base[r] + i + 1, c = base[r + 1] + i + 1, d = base[r + 1] + i;
      if (reverse) fb.idx.push(a, c, b, a, d, c);
      else fb.idx.push(a, b, c, a, c, d);
    }
  }
  return fb.build();
}

/** Flat-shaded side: each polygon edge gets its own vertices. */
function sweepFlatFace(path, pts, opts) {
  // Duplicate shared corners so normals stay flat per edge.
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) segs.push([pts[i], pts[i + 1]]);
  const parts = segs.map((s) => sweepFace(path, s, opts));
  // merge
  const pos = [], uv = [], idx = [];
  const lens = segs.map((s) => Math.hypot(s[1].x - s[0].x, s[1].y - s[0].y));
  const total = lens.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  parts.forEach((p, k) => {
    const off = pos.length / 3;
    for (let i = 0; i < p.positions.length; i++) pos.push(p.positions[i]);
    for (let i = 0; i < p.uvs.length; i += 2) uv.push((acc + p.uvs[i] * lens[k]) / total, p.uvs[i + 1]);
    for (const i of p.indices) idx.push(i + off);
    acc += lens[k];
  });
  return { positions: new Float32Array(pos), uvs: new Float32Array(uv), indices: new Uint32Array(idx) };
}

/** Cap at a path point: polygon outline (with optional hole) triangulated. */
function capFace(path, prof, atEnd) {
  const pp = path.pts[atEnd ? path.pts.length - 1 : 0];
  const outer = prof.outer;
  let contour, holes = [];
  const open = prof.open;
  if (prof.inner) {
    if (open) {
      contour = outer.concat(prof.inner.slice().reverse());
    } else {
      contour = outer.slice(0, -1);
      holes = [prof.inner.slice(0, -1)];
    }
  } else {
    contour = open ? outer.concat([{ x: 0, y: 0 }]) : outer.slice(0, -1);
  }
  const all = contour.concat(...holes);
  const v2 = (a) => a.map((p) => new Vector2(p.x, p.y));
  let tris;
  try {
    tris = ShapeUtils.triangulateShape(v2(contour), holes.map(v2));
  } catch {
    tris = [];
  }
  const fb = new FaceBuilder();
  for (const p of all) {
    const r = quatRotate(pp.rot, p.x * pp.scale[0], p.y * pp.scale[1], 0);
    // planar mapping from the profile plane
    fb.vert([r[0] + pp.pos[0], r[1] + pp.pos[1], r[2] + pp.pos[2]], atEnd ? p.x + 0.5 : 0.5 - p.x, p.y + 0.5);
  }
  // Determine winding: top cap faces +normal along path direction
  const ccw = ShapeUtils.isClockWise(v2(contour)) ? !atEnd : atEnd;
  for (const t of tris) {
    if (ccw) fb.idx.push(t[0], t[1], t[2]);
    else fb.idx.push(t[0], t[2], t[1]);
  }
  return fb.build();
}

/** Cut face between outer and inner (or centre) at one profile end. */
function cutFace(path, prof, atBegin) {
  const o = atBegin ? prof.outer[0] : prof.outer[prof.outer.length - 1];
  const i = prof.inner ? (atBegin ? prof.inner[0] : prof.inner[prof.inner.length - 1]) : { x: 0, y: 0 };
  const pts = atBegin ? [i, o] : [o, i];
  return sweepFace(path, pts);
}

/**
 * Generate prim geometry. `lod` is a 0..1 detail scale.
 * Returns an array of faces in texture-entry order: { positions, uvs, indices }.
 */
export function generatePrim(vp, lod = 1) {
  const detail = Math.max(0.25, Math.min(1, lod));
  const prof = buildProfile(vp, detail);
  const path = buildPath(vp, detail);
  const faces = [];
  // On circular paths with an inside-out sweep the winding flips.
  const isCircle = path.curve === PATH_CIRCLE || path.curve === PATH_CIRCLE2;
  if (path.open) faces.push(capFace(path, prof, true));
  for (const f of prof.outerFaces) faces.push(prof.flat ? sweepFlatFace(path, f) : sweepFace(path, f));
  if (prof.inner) {
    const inner = prof.inner.slice().reverse();
    faces.push(prof.inner.flat ? sweepFlatFace(path, inner) : sweepFace(path, inner));
  }
  if (path.open) faces.push(capFace(path, prof, false));
  if (prof.open) {
    faces.push(cutFace(path, prof, true));
    faces.push(cutFace(path, prof, false));
  }
  void isCircle;
  return faces;
}

// ---------------------------------------------------------------------------
// Sculpted prims
// ---------------------------------------------------------------------------
/**
 * Build a sculpt mesh from RGBA pixels (the sculpt map, rows bottom-up as
 * decoded for GL). Sampling follows the desktop viewer: the vertex grid is
 * limited by the map size (a quarter of its pixels) and a level-of-detail
 * budget, and keeps the map's aspect ratio. Rows run along the path, columns
 * along the profile; pixels are sampled by floor; sphere poles collapse to
 * the middle column; torus wraps vertically; sphere/torus/cylinder wrap
 * horizontally. Mirror flips X, and mirror XOR invert reverses the columns
 * (which also turns the faces the other way). Single face.
 */
export function generateSculpt(rgba, w, h, type, mirror, invert, lod = 1) {
  if (w * h < 4) return [];
  const sidesForLod = Math.round(32 * Math.max(0.25, Math.min(1, lod))); // ~32x32 at full detail
  const budget = Math.min(sidesForLod * sidesForLod, Math.max(16, Math.floor((w * h) / 4)));
  const ratio = w / h || 1;
  let rows = Math.max(4, Math.floor(Math.sqrt(budget / ratio)));
  const cols = Math.max(4, Math.floor(budget / rows));
  rows = Math.max(4, Math.floor(budget / cols));
  const reverse = !!mirror !== !!invert;
  const fb = new FaceBuilder();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tc = reverse ? cols - 1 - c : c;
      let x = Math.floor((tc / (cols - 1)) * w);
      let y = Math.floor((r / (rows - 1)) * h);
      if (y === 0 && type === SCULPT_TYPE.SPHERE) x = Math.floor(w / 2);
      if (y >= h) {
        y = type === SCULPT_TYPE.TORUS ? 0 : h - 1;
        if (type === SCULPT_TYPE.SPHERE) x = Math.floor(w / 2);
      }
      if (x >= w) x = type === SCULPT_TYPE.SPHERE || type === SCULPT_TYPE.TORUS || type === SCULPT_TYPE.CYLINDER ? 0 : w - 1;
      const o = (y * w + x) * 4;
      let X = rgba[o] / 255 - 0.5;
      if (mirror) X = -X;
      fb.vert([X, rgba[o + 1] / 255 - 0.5, rgba[o + 2] / 255 - 0.5], c / (cols - 1), r / (rows - 1));
    }
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      fb.idx.push(a, b, e, a, e, d);
    }
  }
  return [fb.build()];
}

export const SCULPT_TYPE = { SPHERE: 1, TORUS: 2, PLANE: 3, CYLINDER: 4, MESH: 5 };
