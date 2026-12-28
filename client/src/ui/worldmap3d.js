// 3D map: the world map seen from an angle. The map server's region pictures
// are laid over terrain: the real heights for the regions the account is
// connected to, and heights guessed from the picture for every other region
// (ui/map-relief.js), since the grid tells nothing more about them. Region
// names, you and the people around you stand on it. Drag to move, right-drag
// to turn and tilt, scroll to zoom, double-click to teleport.
//
// It works beside the flat map (ui/worldmap.js), which keeps asking for the
// region names and whose list of them this one reads.
import * as THREE from "three";
import { MapControls } from "three/addons/controls/MapControls.js";
import { IS_TAURI, nativeFetch } from "../net/platform.js";
import { GRID, estimateHeights, applyTerrain, slopeShade, tileLevel } from "./map-relief.js";

const SEA = 0x1e3452, SKY = 0x0b1220;
const MAX_TILES = 500; // kept, shown or not
const LOADS = 6; // tiles fetched at a time
const HELP = "Drag to move · right-drag to turn and tilt · scroll to zoom";

export class WorldMap3D {
  /**
   * @param {object} o
   * @param {HTMLCanvasElement} o.canvas
   * @param {HTMLElement} [o.status] line under the map for the hovered spot
   * @param {object} o.agent
   * @param {object} o.map the flat map: its region names (blocks) and requestBlocks()
   * @param {(name: string, x: number, y: number) => void} o.onTeleport
   */
  constructor({ canvas, status, agent, map, onTeleport }) {
    Object.assign(this, { canvas, status, agent, map, onTeleport });
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
    this.renderer.setClearColor(SKY);
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(SKY, 1000, 3000);
    this.camera = new THREE.PerspectiveCamera(45, 1, 5, 50000);

    // the scene's origin is a region corner near where the map opens: x is east, y up, z south
    const me = this.me();
    this.ox = Math.floor((me?.[0] ?? map.cx ?? 256000) / 256) * 256;
    this.oy = Math.floor((me?.[1] ?? map.cy ?? 256000) / 256) * 256;

    this.sea = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: SEA }));
    this.scene.add(this.sea);
    this.tileGroup = new THREE.Group();
    this.scene.add(this.tileGroup);
    this.tiles = new Map(); // "z-x-y" -> tile
    this.queue = [];
    this.loading = 0;
    this.level = 1;

    const dot = dotTexture();
    const points = (color, size) => {
      const p = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color, size, map: dot, sizeAttenuation: false, transparent: true, depthTest: false, fog: false }));
      p.frustumCulled = false;
      p.renderOrder = 10;
      this.scene.add(p);
      return p;
    };
    this.people = points(0x4ade80, 9);
    this.self = points(0xfacc15, 14);
    this.self.renderOrder = 11;
    this.labels = new Map(); // "x,y" -> { sprite, name }
    this.labelGroup = new THREE.Group();
    this.scene.add(this.labelGroup);

    this.controls = new MapControls(this.camera, canvas);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = false;
    this.controls.zoomToCursor = true;
    this.controls.minDistance = 60;
    this.controls.maxDistance = 256 * 80;
    this.controls.maxPolarAngle = 1.45; // never under the ground
    this.controls.addEventListener("change", () => (this.dirty = this.tilesDirty = true));
    this.setCentre(...(me || [map.cx ?? this.ox + 128, map.cy ?? this.oy + 128]));

    this.raycaster = new THREE.Raycaster();
    this.visible = false;
    this.offBlocks = agent.on("map-blocks", () => (this.tilesDirty = true));
    this.bindInput();
  }

  /** Global metres of our avatar, and its height over the sea. */
  me() {
    const r = this.agent.region, p = this.agent.position;
    if (!r || !p) return null;
    return [r.originX + p[0], r.originY + p[1], Math.max(1, (p[2] || 0) - (r.waterHeight ?? 20))];
  }

  /** Where the view looks, in global metres. */
  centre() {
    return [this.ox + this.controls.target.x, this.oy - this.controls.target.z];
  }

  /** Look at a place, from the south and above; the angle and distance stay when there is one already. */
  setCentre(gx, gy) {
    const t = this.controls.target;
    const off = this.camera.position.clone().sub(t);
    if (!this.placed) off.set(0, 420, 520);
    this.placed = true;
    t.set(gx - this.ox, 0, -(gy - this.oy));
    this.camera.position.copy(t).add(off);
    this.controls.update();
    this.dirty = this.tilesDirty = true;
  }

  recentre() {
    const me = this.me();
    if (me) this.setCentre(me[0], me[1]);
  }

  show() {
    if (this.visible) return;
    this.visible = true;
    this.setStatus(HELP);
    this.dirty = this.tilesDirty = true;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1000); // people move, terrain arrives
    this.tick();
    const frame = () => {
      // the panel's × hides the map without telling us
      if (!this.visible || this.canvas.offsetParent === null) return this.hide();
      this.raf = requestAnimationFrame(frame);
      this.resize();
      if (this.tilesDirty) this.updateTiles();
      if (this.dirty) {
        this.dirty = false;
        this.renderer.render(this.scene, this.camera);
      }
    };
    this.raf = requestAnimationFrame(frame);
  }

  hide() {
    this.visible = false;
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
  }

  dispose() {
    this.hide();
    this.offBlocks?.();
    this.controls.dispose();
    for (const t of this.tiles.values()) this.dropTile(t);
    this.tiles.clear();
    for (const l of this.labels.values()) disposeSprite(l.sprite);
    this.labels.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  resize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h || (w === this.w && h === this.h)) return;
    this.w = w;
    this.h = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  setStatus(text) {
    if (this.status) this.status.textContent = text;
  }

  // ---- input --------------------------------------------------------------------------------
  bindInput() {
    const c = this.canvas;
    c.addEventListener("contextmenu", (e) => e.preventDefault()); // the right button turns the view
    let hoverAt = null;
    c.addEventListener("pointermove", (e) => {
      if (e.buttons) return;
      const first = !hoverAt;
      hoverAt = [e.clientX, e.clientY];
      if (!first) return;
      requestAnimationFrame(() => {
        const at = hoverAt;
        hoverAt = null;
        if (this.visible) this.hover(at[0], at[1]);
      });
    });
    c.addEventListener("pointerleave", () => this.visible && this.setStatus(HELP));
    c.addEventListener("dblclick", (e) => {
      const g = this.pick(e.clientX, e.clientY);
      if (!g) return;
      const rx = Math.floor(g[0] / 256), ry = Math.floor(g[1] / 256);
      const b = this.map.blocks.get(`${rx},${ry}`);
      if (!b) return this.setStatus("No region there.");
      this.onTeleport(b.name, Math.round(g[0] - rx * 256), Math.round(g[1] - ry * 256));
    });
  }

  /** The place on the map under a screen position, in global metres. */
  pick(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    this.raycaster.setFromCamera(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), this.camera);
    const meshes = [];
    for (const t of this.tiles.values()) if (t.mesh && t.group.visible && t.wanted) meshes.push(t.mesh);
    let p = this.raycaster.intersectObjects(meshes, false)[0]?.point;
    p ||= this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    return p ? [this.ox + p.x, this.oy - p.z] : null;
  }

  hover(clientX, clientY) {
    const g = this.pick(clientX, clientY);
    const rx = g ? Math.floor(g[0] / 256) : 0, ry = g ? Math.floor(g[1] / 256) : 0;
    const b = g && this.map.blocks.get(`${rx},${ry}`);
    this.setStatus(b ? `${b.name} (${Math.floor(g[0] - rx * 256)}, ${Math.floor(g[1] - ry * 256)}) · double-click to teleport` : HELP);
  }

  // ---- tiles --------------------------------------------------------------------------------
  /** The grid's map tile server, from the login response ("" when it has none). */
  get tileBase() {
    return this.map.tileBase;
  }

  /** The region we are connected to at these grid coordinates, if any. */
  regionAt(rx, ry) {
    return this.map.regionAt(rx, ry);
  }

  /** Choose the tiles for what the camera sees, ask for the missing ones, and put up the region names. */
  updateTiles() {
    this.tilesDirty = false;
    const target = this.controls.target;
    const dist = this.camera.position.distanceTo(target);
    const view = dist * 2.4; // metres across, about
    const z = tileLevel(view);
    const span = 1 << (z - 1);
    const size = span * 256;
    this.level = z;
    this.camera.near = Math.max(2, dist / 100);
    this.camera.far = dist * 40;
    this.camera.updateProjectionMatrix();
    this.scene.fog.near = dist * 1.7;
    this.scene.fog.far = dist * 2.6 + size;
    this.sea.position.set(this.camera.position.x, -2 * span, this.camera.position.z);
    this.sea.scale.setScalar(this.camera.far * 2);

    const [gx, gy] = this.centre();
    const cx = Math.floor(gx / size), cy = Math.floor(gy / size);
    const R = Math.min(7, Math.ceil(view / 2 / size) + 1);
    this.map.requestBlocks(Math.max(0, (cx - R) * span), Math.max(0, (cy - R) * span), Math.max(0, (cx + R + 1) * span), Math.max(0, (cy + R + 1) * span));
    const base = this.tileBase;
    const wanted = new Set();
    let pending = 0;
    if (base) {
      // nearest first, so the middle of the view fills in before its edges
      const cells = [];
      for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) cells.push([dx, dy]);
      cells.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]));
      for (const [dx, dy] of cells) {
        const tx = (cx + dx) * span, ty = (cy + dy) * span;
        if (tx < 0 || ty < 0) continue;
        const key = `${z}-${tx}-${ty}`;
        wanted.add(key);
        let t = this.tiles.get(key);
        if (!t) {
          t = { key, z, tx, ty, span, state: "loading", group: new THREE.Group(), mesh: null, url: `${base}map-${z}-${tx}-${ty}-objects.jpg` };
          t.group.position.set(tx * 256 - this.ox, 0, -(ty * 256 - this.oy));
          this.tiles.set(key, t);
          this.tileGroup.add(t.group);
          this.queue.push(t);
        }
        if (t.state === "loading") pending++;
      }
    }
    // tiles of the zoom level before stay up until this level's have come
    for (const t of this.tiles.values()) {
      t.wanted = wanted.has(t.key);
      if (t.wanted) {
        t.group.visible = true;
        t.group.position.y = 0;
      } else if (t.z === z || !pending) t.group.visible = false;
      else if (t.group.visible) t.group.position.y = -0.8 * t.span;
    }
    if (this.tiles.size > MAX_TILES) {
      for (const t of [...this.tiles.values()]) {
        if (this.tiles.size <= MAX_TILES * 0.8) break;
        if (t.wanted || t.group.visible || t.state === "loading") continue;
        this.dropTile(t);
        this.tiles.delete(t.key);
      }
    }
    this.pump();
    this.updateLabels(z, gx, gy);
    this.dirty = true;
  }

  dropTile(t) {
    this.tileGroup.remove(t.group);
    t.mesh?.geometry.dispose();
    t.flat?.geometry.dispose();
    t.material?.dispose();
    t.texture?.dispose();
    t.mesh = t.flat = null;
  }

  pump() {
    while (this.loading < LOADS && this.queue.length) {
      const t = this.queue.shift();
      if (!t.wanted || !this.tiles.has(t.key)) {
        // not in view any more: forgotten, and asked for again if it comes back
        if (this.tiles.get(t.key) === t) {
          this.dropTile(t);
          this.tiles.delete(t.key);
        }
        continue;
      }
      this.loading++;
      this.loadTile(t)
        .then((img) => this.tiles.get(t.key) === t && this.buildTile(t, img))
        .catch(() => {})
        .finally(() => {
          if (t.state === "loading") t.state = "none"; // the sea has no tiles
          this.loading--;
          this.tilesDirty = true;
          this.pump();
        });
    }
  }

  /**
   * A tile as a picture whose pixels can be read and drawn by the GPU. Map
   * servers send no CORS headers: the desktop app fetches natively, the
   * browser through the relay (/api/maptile).
   */
  async loadTile(t) {
    const res = IS_TAURI
      ? await nativeFetch(t.url)
      : await fetch(`/api/maptile?${new URLSearchParams({ url: t.url })}`, { headers: { "X-Relay-Token": this.agent.caps?.token || "" } });
    if (!res.ok) throw new Error(`tile ${res.status}`);
    const url = URL.createObjectURL(await res.blob());
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  buildTile(t, img) {
    const n = GRID, size = t.span * 256, step = size / (n - 1);
    // the picture, small, for the heights guessed from it
    const cv = document.createElement("canvas");
    cv.width = cv.height = n;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, n, n);
    t.guess = estimateHeights(ctx.getImageData(0, 0, n, n).data, n, Math.min(4, t.span));

    t.texture = new THREE.Texture(img);
    t.texture.colorSpace = THREE.SRGBColorSpace;
    t.texture.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    t.texture.needsUpdate = true;
    t.material = new THREE.MeshBasicMaterial({ map: t.texture, vertexColors: true });

    const pos = new Float32Array(n * n * 3), uv = new Float32Array(n * n * 2), index = [];
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * n + i;
        pos[k * 3] = i * step;
        pos[k * 3 + 2] = -j * step;
        uv[k * 2] = i / (n - 1);
        uv[k * 2 + 1] = j / (n - 1);
        if (i < n - 1 && j < n - 1) index.push(k, k + 1, k + n, k + 1, k + n + 1, k + n);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * n * 3), 3));
    geo.setIndex(index);
    t.mesh = new THREE.Mesh(geo, t.material);
    // the same picture flat underneath: no gaps where neighbours' heights differ at the edge
    t.flat = new THREE.Mesh(new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2), t.material);
    t.flat.geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(12).fill(1), 3));
    t.flat.position.set(size / 2, -0.4 * t.span, -size / 2);
    t.group.add(t.flat, t.mesh);
    t.state = "ready";
    this.shapeTile(t);
  }

  /** Set a tile's heights: the guess, and the real terrain where we have it. */
  shapeTile(t) {
    const n = GRID;
    const h = Float32Array.from(t.guess);
    const r = t.z === 1 ? this.regionAt(t.tx, t.ty) : null;
    t.terrain = r?.heightmap ? r.heightmap.version : -1;
    if (r?.heightmap) applyTerrain(h, r.heightmap, r.waterHeight ?? 20, n);
    const shade = slopeShade(h, n, (t.span * 256) / (n - 1));
    const geo = t.mesh.geometry, pos = geo.attributes.position.array, col = geo.attributes.color.array;
    for (let k = 0; k < n * n; k++) {
      pos[k * 3 + 1] = h[k];
      col[k * 3] = col[k * 3 + 1] = col[k * 3 + 2] = shade[k];
    }
    geo.attributes.position.needsUpdate = geo.attributes.color.needsUpdate = true;
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    this.dirty = true;
  }

  // ---- names and people ------------------------------------------------------------------------
  /** Region names over the regions near the middle of the view, while a tile is a region or four. */
  updateLabels(z, gx, gy) {
    const show = new Set();
    if (z <= 2) {
      const cx = Math.floor(gx / 256), cy = Math.floor(gy / 256), R = z === 1 ? 4 : 5;
      for (let rx = cx - R; rx <= cx + R; rx++) {
        for (let ry = cy - R; ry <= cy + R; ry++) {
          const key = `${rx},${ry}`;
          const b = this.map.blocks.get(key);
          if (!b?.name) continue;
          show.add(key);
          let l = this.labels.get(key);
          if (l && l.name !== b.name) {
            this.labelGroup.remove(l.sprite);
            disposeSprite(l.sprite);
            l = null;
          }
          if (!l) {
            l = { name: b.name, sprite: textSprite(b.name) };
            l.sprite.position.set(rx * 256 + 128 - this.ox, 45, -(ry * 256 + 128 - this.oy));
            this.labels.set(key, l);
            this.labelGroup.add(l.sprite);
          }
        }
      }
    }
    for (const [key, l] of this.labels) {
      l.sprite.visible = show.has(key);
      if (!l.sprite.visible && this.labels.size > 300) {
        this.labelGroup.remove(l.sprite);
        disposeSprite(l.sprite);
        this.labels.delete(key);
      }
    }
  }

  /** Once a second: where people are, and terrain that has arrived since. */
  tick() {
    if (!this.visible) return;
    const people = [];
    for (const r of this.agent.regions?.values?.() || []) {
      const water = r.waterHeight ?? 20;
      for (const c of r.coarse || []) {
        if (!c.id || c.id === this.agent.agentId) continue;
        // a coarse height of 0 is "not known" (and 1020 "above that"): stand them on the ground
        const y = c.z > 0 && c.z < 1020 ? c.z - water : (r.heightmap?.sample(c.x, c.y) ?? water) - water;
        people.push(r.originX + c.x - this.ox, Math.max(1, y) + 2, -(r.originY + c.y - this.oy));
      }
    }
    this.people.geometry.setAttribute("position", new THREE.Float32BufferAttribute(people, 3));
    const me = this.me();
    this.self.geometry.setAttribute("position", new THREE.Float32BufferAttribute(me ? [me[0] - this.ox, me[2] + 2, -(me[1] - this.oy)] : [], 3));
    for (const t of this.tiles.values()) {
      if (t.state !== "ready" || t.z !== 1 || !t.group.visible) continue;
      const r = this.regionAt(t.tx, t.ty);
      if ((r?.heightmap ? r.heightmap.version : -1) !== t.terrain) this.shapeTile(t);
    }
    this.dirty = true;
  }
}

/** A round dot for people. */
function dotTexture() {
  const cv = document.createElement("canvas");
  cv.width = cv.height = 32;
  const ctx = cv.getContext("2d");
  ctx.beginPath();
  ctx.arc(16, 16, 12, 0, Math.PI * 2);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(0,0,0,0.8)";
  ctx.stroke();
  return new THREE.CanvasTexture(cv);
}

/** A name that keeps its size on screen however far away it is. */
function textSprite(text) {
  const cv = document.createElement("canvas");
  let ctx = cv.getContext("2d");
  const font = "600 26px system-ui, sans-serif";
  ctx.font = font;
  cv.width = Math.ceil(ctx.measureText(text).width) + 14;
  cv.height = 36;
  ctx = cv.getContext("2d");
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.lineWidth = 5;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(0,0,0,0.8)";
  ctx.strokeText(text, 7, 19);
  ctx.fillStyle = "#fff";
  ctx.fillText(text, 7, 19);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, sizeAttenuation: false, depthTest: false, transparent: true, fog: false }));
  const h = 0.03;
  s.scale.set((h * cv.width) / cv.height, h, 1);
  s.center.set(0.5, 0);
  s.renderOrder = 9;
  return s;
}

function disposeSprite(s) {
  s.material.map?.dispose();
  s.material.dispose();
}
