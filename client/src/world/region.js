// Per-simulator world state: objects, terrain, region info.
import { Heightmap } from "./terrain.js";

export function handleToGrid(handle) {
  const h = BigInt(handle);
  return { x: Number(h >> 32n), y: Number(h & 0xffffffffn) };
}

export function gridToHandle(x, y) {
  return (BigInt(Math.floor(x)) << 32n) | BigInt(Math.floor(y));
}

export class Region {
  constructor(handle) {
    this.handle = BigInt(handle);
    const g = handleToGrid(this.handle);
    this.originX = g.x; // global metres of the region's SW corner
    this.originY = g.y;
    this.name = "";
    this.id = null;
    this.size = 256;
    this.heightmap = new Heightmap(256);
    this.waterHeight = 20;
    this.terrain = { detail: [], startHeight: [10, 10, 10, 10], heightRange: [60, 60, 60, 60] };
    this.objects = new Map(); // localId -> obj
    this.byUuid = new Map(); // fullId -> localId
    this.children = new Map(); // parentLocalId -> Set(localId)
    this.flags = 0;
    this.access = 0;
    this.circuit = null;
    this.caps = {};
    this.eq = null;
    this.handshakeDone = false;
    this.coarse = []; // [{ id, x, y, z }]
  }

  upsert(o) {
    const prev = this.objects.get(o.localId);
    if (prev && prev.parentId !== o.parentId) this.unlinkChild(prev);
    const obj = prev ? Object.assign(prev, o) : o;
    if (!prev) this.objects.set(o.localId, obj);
    if (obj.fullId) this.byUuid.set(obj.fullId, obj.localId);
    if (obj.parentId) {
      let set = this.children.get(obj.parentId);
      if (!set) this.children.set(obj.parentId, (set = new Set()));
      set.add(obj.localId);
    }
    return { obj, isNew: !prev };
  }

  unlinkChild(o) {
    if (!o.parentId) return;
    this.children.get(o.parentId)?.delete(o.localId);
  }

  remove(localId) {
    const o = this.objects.get(localId);
    if (!o) return [];
    const removed = [o];
    this.objects.delete(localId);
    if (o.fullId) this.byUuid.delete(o.fullId);
    this.unlinkChild(o);
    const kids = this.children.get(localId);
    if (kids) {
      for (const k of [...kids]) removed.push(...this.remove(k));
      this.children.delete(localId);
    }
    return removed;
  }

  getByUuid(id) {
    const l = this.byUuid.get(id);
    return l === undefined ? null : this.objects.get(l);
  }
}
