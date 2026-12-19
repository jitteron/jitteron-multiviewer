// The parcels of a region: where their borders run, and which parcel each
// 4 m square of land belongs to.
//
// The simulator sends ParcelOverlay by itself (four packets of 1024 bytes, one
// byte for each of the 64 x 64 squares, south to north): the low bits say who
// owns the square, 0x40 that a border runs along its west side, 0x80 along its
// south side. A parcel's own facts come in ParcelProperties, asked for one
// square at a time: name, owner, area, prims, flags, and a bitmap of the
// squares it covers (one bit a square, least significant bit first).
export const CELLS = 64; // squares across a region
export const CELL = 4; // metres
const N = CELLS * CELLS;

export const OVERLAY = { PUBLIC: 0, OWNED: 1, GROUP: 2, SELF: 3, FOR_SALE: 4, AUCTION: 5, TYPE_MASK: 0x0f, WEST_LINE: 0x40, SOUTH_LINE: 0x80 };
const OWNERSHIP = ["public", "owned", "group", "yours", "for sale", "auction"];

// ParcelFlags worth telling an agent about (llparcelflags.h)
export const PARCEL_FLAGS = {
  fly: 1 << 0,
  otherScripts: 1 << 1,
  forSale: 1 << 2,
  landmarks: 1 << 3,
  terraform: 1 << 4,
  damage: 1 << 5,
  build: 1 << 6,
  groupAccessOnly: 1 << 8,
  accessList: 1 << 9,
  banList: 1 << 10,
  showInSearch: 1 << 12,
  noPush: 1 << 21,
  groupScripts: 1 << 25,
  groupBuild: 1 << 26,
  objectEntry: 1 << 27,
  voice: 1 << 29,
};

const NULL_UUID = "00000000-0000-0000-0000-000000000000";
const text = (v) => (v instanceof Uint8Array ? new TextDecoder().decode(v).replace(/\0+$/, "") : v === undefined || v === null ? "" : String(v));
// the event queue sends 32-bit flags as four bytes, most significant first
const u32 = (v) => (v instanceof Uint8Array ? (v.length >= 4 ? ((v[0] << 24) | (v[1] << 16) | (v[2] << 8) | v[3]) >>> 0 : 0) : Number(v) >>> 0);
const vec3 = (v) => (Array.isArray(v) && v.length >= 3 ? v.slice(0, 3).map(Number) : null);

/** The region's parcel state, made on first use. */
export function parcelState(region) {
  if (!region.parcelCells) {
    region.parcelCells = new Int32Array(N).fill(-1); // square -> the parcel's local id; -1 unknown
    region.parcels = new Map(); // local id -> parcel
    region.parcelVersion = 0; // goes up when borders or parcels change
  }
  return region;
}

/** One ParcelOverlay packet. */
export function applyOverlay(region, seq, data) {
  parcelState(region);
  if (!(data instanceof Uint8Array) || !Number.isInteger(seq) || seq < 0) return;
  const at = seq * data.length;
  if (at + data.length > N) return; // a larger region than Second Life's: not read
  region.parcelOverlay ??= new Uint8Array(N);
  region.parcelOverlay.set(data, at);
  region.overlaySeen = (region.overlaySeen || 0) | (1 << seq);
  region.overlayComplete = (seq + 1) * data.length >= N ? true : region.overlayComplete || false;
  region.parcelVersion++;
}

/** Record a ParcelProperties answer (its ParcelData block, UDP or LLSD); returns the parcel. */
export function recordParcel(region, d) {
  parcelState(region);
  const localId = Number(d.LocalID);
  if (!Number.isFinite(localId)) return null;
  const flags = u32(d.ParcelFlags);
  const p = {
    localId,
    name: text(d.Name),
    description: text(d.Desc),
    area: Number(d.Area) || 0,
    ownerId: d.OwnerID && d.OwnerID !== NULL_UUID ? String(d.OwnerID) : null,
    groupOwned: !!d.IsGroupOwned,
    groupId: d.GroupID && d.GroupID !== NULL_UUID ? String(d.GroupID) : null,
    flags,
    salePrice: Number(d.SalePrice) || 0,
    prims: { used: Number(d.TotalPrims) || 0, max: Number(d.MaxPrims) || 0, owner: Number(d.OwnerPrims) || 0, group: Number(d.GroupPrims) || 0, others: Number(d.OtherPrims) || 0 },
    landing: vec3(d.UserLocation),
    min: vec3(d.AABBMin),
    max: vec3(d.AABBMax),
    musicUrl: text(d.MusicURL),
    seeAvatars: d.SeeAVs === undefined ? true : !!d.SeeAVs,
    cells: 0,
    label: null, // [x, y] metres: a spot inside it for its name
  };
  const bm = d.Bitmap instanceof Uint8Array ? d.Bitmap : null;
  if (bm && bm.length >= N / 8) {
    const cells = region.parcelCells;
    // squares it had and no longer has (the land was divided) are unknown again
    for (let i = 0; i < N; i++) if (cells[i] === localId) cells[i] = -1;
    let sx = 0, sy = 0, n = 0;
    for (let i = 0; i < N; i++) {
      if (!(bm[i >> 3] & (1 << (i & 7)))) continue;
      cells[i] = localId;
      sx += i % CELLS;
      sy += Math.floor(i / CELLS);
      n++;
    }
    p.cells = n;
    if (n) {
      // the square of the parcel nearest its middle: inside it whatever its shape
      const mx = sx / n, my = sy / n;
      let best = -1, bd = Infinity;
      for (let i = 0; i < N; i++) {
        if (cells[i] !== localId) continue;
        const dd = (i % CELLS - mx) ** 2 + (Math.floor(i / CELLS) - my) ** 2;
        if (dd < bd) [bd, best] = [dd, i];
      }
      p.label = [((best % CELLS) + 0.5) * CELL, (Math.floor(best / CELLS) + 0.5) * CELL];
    }
  }
  region.parcels.set(localId, p);
  region.parcelVersion++;
  return p;
}

/** The parcel at a place in the region (metres), or null when it is not known yet. */
export function parcelAt(region, x, y) {
  if (!region?.parcelCells) return null;
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  if (cx < 0 || cy < 0 || cx >= CELLS || cy >= CELLS) return null;
  const id = region.parcelCells[cy * CELLS + cx];
  return id >= 0 ? region.parcels.get(id) || null : null;
}

/** Who owns a square, in a word, as the overlay says (null without one). */
export function ownershipAt(region, x, y) {
  if (!region?.overlayComplete) return null;
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  if (cx < 0 || cy < 0 || cx >= CELLS || cy >= CELLS) return null;
  return OWNERSHIP[region.parcelOverlay[cy * CELLS + cx] & OVERLAY.TYPE_MASK] || null;
}

/**
 * One square of each piece of land the borders enclose (a parcel in two
 * pieces gives two): what to ask the simulator about to learn every parcel
 * with few questions. Empty without a whole overlay.
 */
export function overlayPieces(region) {
  if (!region?.overlayComplete) return [];
  const ov = region.parcelOverlay;
  const seen = new Uint8Array(N);
  const out = [];
  const stack = [];
  for (let start = 0; start < N; start++) {
    if (seen[start]) continue;
    out.push(start);
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      const x = i % CELLS, y = Math.floor(i / CELLS);
      const go = (j) => {
        if (!seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0 && !(ov[i] & OVERLAY.WEST_LINE)) go(i - 1);
      if (x < CELLS - 1 && !(ov[i + 1] & OVERLAY.WEST_LINE)) go(i + 1);
      if (y > 0 && !(ov[i] & OVERLAY.SOUTH_LINE)) go(i - CELLS);
      if (y < CELLS - 1 && !(ov[i + CELLS] & OVERLAY.SOUTH_LINE)) go(i + CELLS);
    }
  }
  return out;
}

/**
 * The borders between parcels as line segments [x1, y1, x2, y2, …] in metres,
 * runs along a line joined: from the overlay, or without one from the squares
 * known so far. The region's own edge is not included.
 */
export function parcelBorders(region) {
  if (!region?.parcelCells && !region?.overlayComplete) return [];
  if (region.borderCache?.version === region.parcelVersion) return region.borderCache.lines;
  const ov = region.overlayComplete ? region.parcelOverlay : null;
  const cells = region.parcelCells;
  const differ = (a, b) => cells[a] >= 0 && cells[b] >= 0 && cells[a] !== cells[b];
  const west = (x, y) => x > 0 && (ov ? !!(ov[y * CELLS + x] & OVERLAY.WEST_LINE) : differ(y * CELLS + x, y * CELLS + x - 1));
  const south = (x, y) => y > 0 && (ov ? !!(ov[y * CELLS + x] & OVERLAY.SOUTH_LINE) : differ(y * CELLS + x, (y - 1) * CELLS + x));
  const lines = [];
  for (let x = 1; x < CELLS; x++) {
    for (let y = 0; y < CELLS; y++) {
      if (!west(x, y)) continue;
      const y0 = y;
      while (y + 1 < CELLS && west(x, y + 1)) y++;
      lines.push(x * CELL, y0 * CELL, x * CELL, (y + 1) * CELL);
    }
  }
  for (let y = 1; y < CELLS; y++) {
    for (let x = 0; x < CELLS; x++) {
      if (!south(x, y)) continue;
      const x0 = x;
      while (x + 1 < CELLS && south(x + 1, y)) x++;
      lines.push(x0 * CELL, y * CELL, (x + 1) * CELL, y * CELL);
    }
  }
  region.borderCache = { version: region.parcelVersion, lines };
  return lines;
}

/** The parcel flags that are set, by name. */
export function flagNames(flags) {
  return Object.entries(PARCEL_FLAGS).filter(([, bit]) => (flags & bit) !== 0).map(([name]) => name);
}
