// Scene graph for the viewer. Uses three.js' WebGPURenderer, which runs on
// WebGPU when available and falls back to its WebGL2 backend otherwise (or
// when the user forces WebGL2). Coordinates stay in Second Life's frame:
// region-local metres, Z up, X east, Y north.
import * as THREE from "three/webgpu";
import { texture as tslTexture, attribute, positionLocal, vec2, vec3, vec4, float, uniform, uv as uvNode } from "three/tsl";
import { generatePrim, generateSculpt } from "../world/volume.js";
import { PCODE_AVATAR, PCODE_PRIM, PCODE_GRASS, PCODE_TREE, PCODE_NEW_TREE, SCULPT_MESH, textureAnimFrame, surfaceST } from "../world/objects.js";
import { AssetManager, DEFAULT_TEXTURE } from "./assets.js";
import { makeStandIn, makeLabel, ATTACH_POINTS, isHudPoint } from "./avatar.js";
import { attachmentPointFromState } from "../world/objects.js";
import { anonymName } from "../session/rlv.js";
import { CharacterLibrary, AvatarRig } from "../avatar/rig.js";
import { BOM_TEXTURES } from "../avatar/formats.js";
import { MaterialManager, ALPHA_MODE } from "./materials.js";
import { GltfMaterialStore, applyOverride, gltfTransformUV, GLTF_ALPHA, SLOT } from "./gltf-materials.js";
import { Graphics, setShadowMask } from "./graphics.js";
import { ParticleRenderer } from "./particles.js";

const SCENE_QUIET_MS = 1500; // nothing loading for this long: the scene is fully rendered (renderState)
const SCENE_START_MS = 5000; // and never sooner than this after the view started

const IMG_DEFAULT = "d2114404-dd59-4a4d-8e6c-49359e91bbf0"; // shown on BoM faces whose bake is missing
const TEXGEN_PLANAR = 1;
const SELF_ANCHOR = { fixed: 0 }; // our avatar's own assets download first (see anchorOf)

/**
 * Planar texture mapping (texture entry "planar" mode): project the scaled
 * vertex position onto two axes picked from the face normal.
 */
function planarUV(px, py, pz, nx, ny, nz) {
  let bx, by;
  if (nx >= 0.5 || nx <= -0.5) {
    bx = 0;
    by = nx < 0 ? -1 : 1;
  } else {
    bx = ny > 0 ? -1 : 1;
    by = 0;
  }
  // tangent = binormal x normal (binormal has no z component)
  const tx = by * nz, ty = -bx * nz, tz = bx * ny - by * nx;
  const bd = bx * px + by * py;
  const td = tx * px + ty * py + tz * pz;
  return [1 + (bd * 2 - 0.5), -(td * 2 - 0.5)];
}

const ALPHA_EPS = 0.999;
const NULL_KEY = "00000000-0000-0000-0000-000000000000";

/** How far an object (with its linked children) reaches from its root, for draw distance. */
export function cullRadius(e) {
  const s = e.obj.scale || [1, 1, 1];
  let r = e.obj.pcode === PCODE_AVATAR ? 1.5 : Math.hypot(s[0], s[1], s[2]) / 2;
  for (const c of e.group.children) {
    const ce = c.userData.entry;
    if (!ce) continue;
    const cs = ce.obj.scale || [0, 0, 0];
    r = Math.max(r, c.position.length() + Math.hypot(cs[0], cs[1], cs[2]) / 2);
  }
  return r;
}

// HUD attachment points (avatar_lad.xml), before the sideways stretch by the screen's aspect ratio
const HUD_POINTS = {
  31: [0, 0, 0], // HUD Center 2
  32: [0, -0.5, 0.5], // HUD Top Right
  33: [0, 0, 0.5], // HUD Top
  34: [0, 0.5, 0.5], // HUD Top Left
  35: [0, 0, 0], // HUD Center
  36: [0, 0.5, -0.5], // HUD Bottom Left
  37: [0, 0, -0.5], // HUD Bottom
  38: [0, -0.5, -0.5], // HUD Bottom Right
};

export class WorldRenderer {
  constructor(canvas, agent, settings) {
    this.canvas = canvas;
    this.agent = agent;
    this.settings = settings;
    this.assets = new AssetManager();
    this.character = new CharacterLibrary();
    this.legacyMaterials = new MaterialManager(agent);
    this.gltf = new GltfMaterialStore((id) => this.assets.materialAsset(id));
    this.pendingShapes = new Set(); // entries to rebuild once a glTF material has loaded
    this.pbrOn = settings.graphics?.pbr !== false; // draw PBR materials (see setGraphics)
    // when something was last loading or arriving: the scene is "fully rendered" once nothing has been for a moment
    this.busyAt = performance.now();
    this.startedAt = this.busyAt;
    this.loadTimer = setInterval(() => this.sampleLoading(), 250); // also while not drawing (another account on screen)
    this.avatars = new Set(); // entries with a rig
    this.assets.maxTextureSize = settings.maxTextureSize || 1024;
    this.assets.setDetail({ lowRes: settings.assetDetail === "low", textures: settings.loadTextures !== false });
    // a mesh drawn at a low LOD got its high LOD (low detail turned off): rebuild what uses it
    this.assets.onMeshUpgrade = (meshId) => {
      for (const x of this.objects.values()) {
        const sc = x.obj.extra?.sculpt;
        if (sc && sc.type === SCULPT_MESH && sc.textureId === meshId) this.rebuildSoon(x);
      }
    };
    this.objects = new Map(); // key -> entry
    this.regionNodes = new Map(); // handle string -> { group, terrain, water, region }
    this.materials = new Map();
    this.animated = new Set(); // entries with a texture animation (llSetTextureAnim)
    this.materialsByTexture = new Map(); // texture id -> Set(material re-apply fn), for parcel media
    this.media = null; // { id, texture } while parcel video plays on that texture's faces
    this.lastFrame = performance.now();
    this.fps = 0;
    this.frameCount = 0;
    this.fpsTime = 0;
    // Camera, like the desktop viewer: "follow" sits behind the avatar and turns with it;
    // "orbit" (Alt-cam) circles a focus point and stays where it is left until reset.
    this.cam = {
      mode: "follow",
      followDist: 4.5,
      followPitch: 0.25,
      yaw: 0, // world yaw from the focus to the camera (orbit mode)
      pitch: 0.25,
      distance: 4.5,
      focus: null, // fixed focus point (THREE.Vector3), or null to follow the avatar
      mlPitch: 0, // mouselook pitch
      roll: 0, // camera roll (R / T, Shift+Q / Shift+E), radians
    };
    this.camPos = null; // smoothed camera position / look target
    this.camLook = null;
    this.selfEntry = null;
    this.pickables = [];
    this.backendName = "";
    this.labelTick = 0;
    this.hoverLabels = new Set(); // entries with hover text in the world, kept upright each frame
    this.drawDistance = settings.drawDistance || 24; // metres from the camera
    this.assets.setFar(this.drawDistance); // downloads for things beyond it wait
    this.byFullId = new Map(); // object UUID -> entry (particle targets)
  }

  /** Name tags within 96 m, floating text within 24 m (like the desktop viewers' defaults). */
  cullLabels() {
    const cam = this.camera.position;
    const v = new THREE.Vector3();
    for (const e of this.objects.values()) {
      if (!e.label) continue;
      if (this.isHud(e)) {
        e.label.visible = true; // on the screen
        continue;
      }
      e.label.getWorldPosition(v);
      const d = v.distanceTo(cam);
      e.label.visible = d < (e.obj.pcode === PCODE_AVATAR ? 96 : 24);
    }
  }

  async init() {
    const forceWebGL = this.settings.backend === "webgl2" || !navigator.gpu;
    const renderer = new THREE.WebGPURenderer({ canvas: this.canvas, antialias: true, forceWebGL, powerPreference: "high-performance" });
    await renderer.init();
    renderer.setPixelRatio(Math.min(devicePixelRatio, this.settings.pixelRatio || 1.5));
    renderer.setSize(this.canvas.clientWidth, this.canvas.clientHeight, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = false;
    this.renderer = renderer;
    this.assets.renderer = renderer; // textures go to the GPU as soon as they are decoded
    this.backendName = renderer.backend?.isWebGPUBackend ? "WebGPU" : "WebGL2";

    const scene = new THREE.Scene();
    this.scene = scene;
    this.skyColor = new THREE.Color(0x87a9d6);
    scene.background = this.skyColor.clone();
    scene.fog = new THREE.Fog(this.skyColor.clone(), 64, 256);

    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1024);
    camera.up.set(0, 0, 1);
    camera.position.set(128, 120, 40);
    this.camera = camera;

    this.hemi = new THREE.HemisphereLight(0xcfe2ff, 0x5a5040, 1.4);
    this.hemi.position.set(0, 0, 1);
    scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff2dd, 2.2);
    this.sun.position.set(100, 60, 160);
    scene.add(this.sun);
    scene.add(this.sun.target);

    this.world = new THREE.Group(); // regions offset relative to the agent's region
    scene.add(this.world);
    this.setupHud();
    this.gfx = new Graphics(this);
    this.gfx.init();
    this.particles = new ParticleRenderer({ scene, assets: this.assets, maxParticles: this.settings.maxParticles ?? 100 });

    this.character.load().then(() => {
      for (const e of this.objects.values()) if (e.obj.pcode === PCODE_AVATAR) this.buildAvatar(e);
    }).catch(() => {});
    this.setupSky();
    this.resize();
    // the canvas sits in a pane of the multi viewer: follow the pane, not the window
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas);
    this.gfx.apply(this.settings.graphics || {});
    renderer.setAnimationLoop(() => this.frame());
  }

  /**
   * Build the scene from what the agent already knows. The multi viewer turns
   * graphics on for a session that has been online for a while: its regions,
   * terrain, objects and avatars are in the agent's model, not on their way.
   */
  hydrate() {
    const a = this.agent;
    for (const r of a.regions.values()) {
      this.regionNode(r);
      if (r.handshakeDone) this.updateRegionInfo(r);
      this.terrainChanged(r);
    }
    this.onRegionChanged();
    for (const r of a.regions.values()) {
      // parents first, so children find their parent's entry
      const objs = [...r.objects.values()].sort((x, y) => (x.parentId ? 1 : 0) - (y.parentId ? 1 : 0));
      for (const o of objs) {
        try {
          this.objectAdded(r, o);
        } catch (e) {
          console.warn("[hydrate]", e);
        }
      }
    }
    for (const id of a.appearances.keys()) this.applyAppearance(id);
    for (const id of a.animations.keys()) this.applyAnimations(id);
  }

  /** Stop drawing and give back the GPU device, the decoder workers and the scene. */
  dispose() {
    this.disposed = true;
    clearInterval(this.loadTimer);
    this.resizeObserver?.disconnect();
    this.renderer?.setAnimationLoop(null);
    try {
      this.clearAll();
    } catch (e) {
      console.warn("[dispose]", e);
    }
    for (const w of this.assets.pool?.workers || []) {
      try {
        w.terminate();
      } catch {}
    }
    clearInterval(this.assets.pool?.watchdog);
    if (this.assets.pool) this.assets.pool.workers = [];
    try {
      this.renderer?.dispose();
    } catch {}
    this.renderer = null;
  }

  /** What the scene still waits for: downloads and decodes (textures, meshes, materials) and objects to build again. */
  sampleLoading() {
    const n = (this.assets?.pendingCount?.() || 0) + this.pendingShapes.size;
    if (n) this.busyAt = performance.now();
    return n;
  }

  /**
   * Something is about to come into view (the camera was moved), or arrived
   * from the simulator (an object, an avatar's look, land, region settings)
   * and will ask for textures and meshes: not rendered until it has been quiet again.
   */
  markBusy() {
    this.busyAt = performance.now();
  }

  /**
   * Whether the scene is fully rendered: nothing is loading and nothing has
   * been for SCENE_QUIET_MS (what arrives asks for more: an object for its
   * mesh, the mesh for its textures). Never in the first SCENE_START_MS: what
   * is round the avatar is still on its way from the simulator. { rendered, loading }.
   */
  renderState() {
    const loading = this.sampleLoading();
    const now = performance.now();
    return {
      rendered: !loading && now - this.busyAt >= SCENE_QUIET_MS && now - this.startedAt >= SCENE_START_MS,
      loading,
      detail: { ...this.assets.loadingDetail(), rebuilding: this.pendingShapes.size },
    };
  }

  /**
   * For diagnosis (MCP viewer_info): per region the objects (prims) known,
   * those drawn (a shape, in the scene, not culled), culled by draw distance,
   * still without a shape and not in the scene (no parent yet); and the
   * download totals.
   */
  sceneDetail() {
    const regions = {};
    const main = this.agent.region;
    const cam = this.camera?.position;
    const v = new THREE.Vector3();
    for (const e of this.objects.values()) {
      const name = e.region === main ? `${e.region.name || "main"} (here)` : e.region.name || e.regionKey;
      const r = (regions[name] ??= {
        offset: main ? [e.region.originX - main.originX, e.region.originY - main.originY] : null,
        objects: 0, drawn: 0, culled: 0, noShape: 0, unplaced: 0, nearestM: null,
      });
      r.objects++;
      // metres from the camera to the nearest object's edge (as cullObjects measures)
      if (cam && !e.obj.parentId && e.group.parent) {
        e.group.getWorldPosition(v);
        const d = Math.max(0, Math.round(v.distanceTo(cam) - cullRadius(e)));
        if (r.nearestM == null || d < r.nearestM) r.nearestM = d;
      }
      if (!e.group.parent) r.unplaced++;
      if (!e.mesh) r.noShape++;
      if (this.rootOf(e).culled) r.culled++;
      else if (e.mesh && e.group.parent) r.drawn++;
    }
    const a = this.assets;
    let upgrading = 0;
    for (const t of a.textures.values()) if (t.upgrading) upgrading++;
    return { regions, assets: { ...a.stats, textures: a.textures.size, meshes: a.meshes.size, upgrading } };
  }

  /** Firestorm's graphics options (see render/graphics.js). */
  setGraphics(opts) {
    this.gfx?.apply(opts);
    // PBR materials on or off: the faces that have one are drawn again, the other way
    const pbr = opts?.pbr !== false;
    if (pbr === this.pbrOn) return;
    this.pbrOn = pbr;
    for (const e of this.objects.values()) if (e.obj?.extra?.renderMaterials?.length) this.rebuildSoon(e);
  }

  setMaxParticles(n) {
    this.particles?.setMax(n);
  }

  setupSky() {
    // Gradient sky dome that follows the camera
    const geo = new THREE.SphereGeometry(900, 32, 16);
    geo.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(geo.attributes.position.count * 3), 3));
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false });
    this.skyDome = new THREE.Mesh(geo, mat);
    this.skyDome.rotation.x = Math.PI / 2; // Y-up sphere -> Z-up world
    this.skyDome.renderOrder = -10;
    this.skyDome.frustumCulled = false;
    this.paintSky(new THREE.Color(0x3b6fb6), new THREE.Color(0xb9d3ee), new THREE.Color(0x6d7f92));
    this.scene.add(this.skyDome);
  }

  /** Recolour the sky dome: zenith, horizon and below-horizon colours. */
  paintSky(top, horizon, bottom) {
    const geo = this.skyDome.geometry;
    const pos = geo.attributes.position, col = geo.attributes.color;
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const h = pos.getY(i) / 900; // sphere is Y-up; rotated so Y becomes height
      if (h > 0) c.copy(horizon).lerp(top, Math.pow(h, 0.6));
      else c.copy(horizon).lerp(bottom, Math.min(1, -h * 3));
      col.setXYZ(i, c.r, c.g, c.b);
    }
    col.needsUpdate = true;
    this.gfx?.setSkyColor(horizon);
  }

  /**
   * Draw an environment sky (see world/environment.js): sun or moon direction,
   * light colours and the sky gradient. EEP's haze values are scattering
   * coefficients rather than colours, so they're scaled into display colours
   * and blended toward night blue as the sun goes down.
   */
  setEnvironment(sky) {
    const [x, y, z] = sky.sunDir;
    const dir = new THREE.Vector3(x, y, z).normalize();
    this.sunDir = dir.clone();
    const day = THREE.MathUtils.clamp((Math.max(-0.2, dir.z) + 0.1) / 0.4, 0, 1);
    const unit = (v) => {
      const m = Math.max(1, v[0], v[1], v[2]);
      return new THREE.Color(v[0] / m, v[1] / m, v[2] / m);
    };
    // the sun by day, the moon (opposite it) by night
    const light = dir.z >= -0.05 ? dir : dir.clone().negate();
    this.lightDir = light.clone(); // the shadow box follows the camera along this (graphics.js)
    this.sun.position.copy(light).multiplyScalar(200);
    this.sun.color.copy(unit(sky.sunlight)).lerp(new THREE.Color(0x8fa3cc), 1 - day);
    this.sun.intensity = 0.25 + 2.2 * day;
    this.hemi.color.copy(unit(sky.ambient)).lerp(new THREE.Color(0x5a6a99), (1 - day) * 0.5);
    this.hemi.intensity = 0.35 + 1.1 * day;
    const clamp01 = (c) => new THREE.Color(Math.min(1, c.r), Math.min(1, c.g), Math.min(1, c.b));
    const zenith = clamp01(new THREE.Color(...sky.blueDensity).multiplyScalar(1.1)).lerp(new THREE.Color(0x0a1230), 1 - day);
    const horizon = clamp01(new THREE.Color(...sky.blueHorizon).multiplyScalar(1.4)).lerp(new THREE.Color(0x1a2448), 1 - day);
    this.skyDome.material.color.setRGB(1, 1, 1);
    this.paintSky(zenith, horizon, horizon.clone().multiplyScalar(0.6));
    this.scene.background.copy(horizon);
    this.scene.fog.color.copy(horizon);
  }

  setSun(dir) {
    if (!dir) return;
    const [x, y, z] = dir;
    this.sunDir = new THREE.Vector3(x, y, z).normalize();
    this.lightDir = this.sunDir.z >= -0.05 ? this.sunDir.clone() : this.sunDir.clone().negate();
    const elev = Math.max(-0.2, z);
    const day = THREE.MathUtils.clamp((elev + 0.1) / 0.4, 0, 1);
    this.sun.intensity = 0.2 + 2.2 * day;
    this.hemi.intensity = 0.35 + 1.1 * day;
    this.sun.color.setHSL(0.1, 0.6, 0.55 + 0.4 * day);
    const sky = new THREE.Color(0x0d1633).lerp(new THREE.Color(0x87a9d6), day);
    this.scene.background.copy(sky);
    this.scene.fog.color.copy(sky);
    this.skyDome.material.color = new THREE.Color(1, 1, 1).multiplyScalar(0.25 + 0.75 * day);
  }

  /**
   * Objects further than `d` metres from the camera aren't drawn; land and
   * water stay in view to at least 128 m so a short draw distance doesn't
   * fog the whole landscape.
   */
  setDrawDistance(d) {
    this.drawDistance = d;
    this.assets.setFar(d);
    const land = Math.max(128, d);
    this.camera.far = Math.max(256, land * 2.5);
    this.scene.fog.near = land * 0.6;
    this.scene.fog.far = land * 1.4;
    this.cullObjects();
    this.camera.updateProjectionMatrix();
  }

  resize() {
    const w = this.canvas.clientWidth || innerWidth, h = this.canvas.clientHeight || innerHeight;
    this.renderer?.setSize(w, h, false);
    if (this.camera) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    this.layoutHud(w / h);
  }

  // -------------------------------------------------------------------------
  // HUD attachments, drawn as the desktop viewer draws them: over the world,
  // in their own space with an orthographic camera at the origin looking
  // along +X (Y to the left, Z up). The screen is one unit tall and `aspect`
  // wide; the eight HUD points sit at its centre, edges and corners.
  // -------------------------------------------------------------------------
  setupHud() {
    this.hudScene = new THREE.Scene();
    this.hudCamera = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, -100, 100);
    this.hudCamera.up.set(0, 0, 1);
    this.hudCamera.position.set(0, 0, 0);
    this.hudCamera.lookAt(1, 0, 0);
    this.hudRoot = new THREE.Group();
    this.hudRoot.name = "HUD";
    this.hudScene.add(this.hudRoot);
    // even light from the viewer's side, so HUD faces show their textures as made
    this.hudScene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(-1, 0.3, 0.6);
    this.hudScene.add(key);
    this.hudPoints = new Map(); // attachment point -> group
    this.hudHidden = new THREE.Group(); // someone else's HUD (never drawn)
    this.showHud = true;
    this.hudZoom = 1;
  }

  hudPoint(ap) {
    let g = this.hudPoints.get(ap);
    if (!g) {
      g = new THREE.Group();
      g.name = `HUD point ${ap}`;
      this.hudPoints.set(ap, g);
      this.hudRoot.add(g);
      this.layoutHud(this.camera?.aspect || innerWidth / innerHeight);
    }
    return g;
  }

  layoutHud(aspect) {
    if (!this.hudCamera) return;
    const c = this.hudCamera;
    c.left = -0.5 * aspect;
    c.right = 0.5 * aspect;
    c.top = 0.5;
    c.bottom = -0.5;
    c.zoom = this.hudZoom;
    c.updateProjectionMatrix();
    // the HUD root is stretched sideways by the aspect ratio: only the points move, the objects keep their shape
    for (const [ap, g] of this.hudPoints) {
      const p = HUD_POINTS[ap] || [0, 0, 0];
      g.position.set(p[0], p[1] * aspect, p[2]);
    }
  }

  setHudZoom(z) {
    this.hudZoom = Math.max(0.25, Math.min(4, z));
    this.layoutHud(this.camera.aspect);
  }

  /** Is this entry part of a HUD attachment? */
  isHud(e) {
    const root = this.rootOf(e);
    return !!(root.attachPoint && isHudPoint(root.attachPoint));
  }

  // -------------------------------------------------------------------------
  // Regions
  // -------------------------------------------------------------------------
  regionNode(region) {
    const key = String(region.handle);
    let n = this.regionNodes.get(key);
    if (n) return n;
    const group = new THREE.Group();
    group.name = `region ${key}`;
    this.world.add(group);
    n = { group, region, terrain: null, water: null, terrainVersion: -1, terrainDirty: true, terrainMat: null };
    this.regionNodes.set(key, n);
    this.placeRegion(n);
    return n;
  }

  placeRegion(n) {
    const main = this.agent.region;
    if (!main) return;
    n.group.position.set(n.region.originX - main.originX, n.region.originY - main.originY, 0);
  }

  onRegionChanged() {
    for (const n of this.regionNodes.values()) this.placeRegion(n);
    if (this.agent.region) this.assets.setCaps(this.agent.caps, this.agent.region.caps || {});
  }

  removeRegion(region) {
    const key = String(region.handle);
    const n = this.regionNodes.get(key);
    if (!n) return;
    for (const [k, e] of this.objects) if (e.regionKey === key) this.disposeEntry(k, e);
    this.dirtyTerrainAround(n); // the neighbours' edges stop joining it
    this.regionNodes.delete(key);
    n.group.removeFromParent();
    n.terrain?.geometry.dispose();
    n.water?.geometry.dispose();
  }

  clearAll() {
    for (const r of [...this.regionNodes.values()]) this.removeRegion(r.region);
    this.objects.clear();
    this.byFullId.clear();
    this.particles?.clear();
  }

  updateRegionInfo(region) {
    this.markBusy();
    const n = this.regionNode(region);
    // water
    if (!n.water) {
      const geo = new THREE.PlaneGeometry(region.size, region.size, 1, 1);
      n.water = new THREE.Mesh(geo, this.gfx.waterMaterial());
      n.water.renderOrder = 2;
      n.water.userData.noShadow = true; // shadows fall on it, it throws none
      n.water.receiveShadow = true;
      n.group.add(n.water);
    }
    n.water.position.set(region.size / 2, region.size / 2, region.waterHeight);
    // terrain textures
    n.terrainDirty = true;
    this.ensureTerrainMaterial(n);
  }

  ensureTerrainMaterial(n) {
    const region = n.region;
    const detail = region.terrain.detail || [];
    if (n.terrainMat && n.terrainMatKey === detail.join()) return;
    n.terrainMatKey = detail.join();
    const fallback = [0xb8a67e, 0x7fae58, 0x9aa08c, 0xd0d0d0];
    const texNodes = [];
    const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 });
    for (let i = 0; i < 4; i++) {
      const id = detail[i];
      const entry = id && id !== "00000000-0000-0000-0000-000000000000" ? this.assets.texture(id, { priority: 5 }) : null;
      const tex = entry?.texture || solidTexture(fallback[i]);
      const node = tslTexture(tex, positionLocal.xy.div(float(16.0)));
      texNodes.push(node);
      if (entry && entry.state !== "ready") {
        this.assets.texture(id, {
          onReady: (e) => {
            node.value = e.texture;
            mat.needsUpdate = true;
          },
        });
      }
    }
    const w = attribute("splat", "vec4");
    mat.colorNode = texNodes[0].mul(w.x).add(texNodes[1].mul(w.y)).add(texNodes[2].mul(w.z)).add(texNodes[3].mul(w.w));
    n.terrainMat = mat;
    if (n.terrain) n.terrain.material = mat;
    void vec2;
  }

  /** The loaded region node (dx, dy) regions away from n, at the same size. */
  neighbourNode(n, dx, dy) {
    const s = n.region.size;
    for (const m of this.regionNodes.values()) {
      if (m.region.size === s && m.region.originX === n.region.originX + dx * s && m.region.originY === n.region.originY + dy * s) return m;
    }
    return null;
  }

  /** A region's terrain changed, arrived or went: it and its neighbours rebuild (their edges join it). */
  dirtyTerrainAround(n) {
    n.terrainDirty = true;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const m = (dx || dy) && this.neighbourNode(n, dx, dy);
      if (m) m.terrainDirty = true;
    }
  }

  rebuildTerrain(n) {
    const region = n.region;
    const hm = region.heightmap;
    const size = hm.size;
    const seg = size; // one quad per metre
    const verts = (seg + 1) * (seg + 1);
    const pos = new Float32Array(verts * 3);
    const nrm = new Float32Array(verts * 3);
    const splat = new Float32Array(verts * 4);
    const { startHeight: sh, heightRange: hr } = region.terrain;
    const lerp = (a, b, t) => a + (b - a) * t;
    // Heights from -1 to size+1 in this region's metres, read across the
    // borders from the loaded neighbours: the last row and column of vertices
    // are the neighbour's first, and edge normals see both sides, so
    // neighbouring meshes meet without a step or a lighting line. A point
    // whose region isn't loaded takes the nearest loaded sample to its west /
    // south, the same choice every region touching that point makes.
    const near = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) near.push(dx || dy ? this.neighbourNode(n, dx, dy)?.region.heightmap : hm);
    const known = (x, y) => {
      const rx = Math.floor(x / size), ry = Math.floor(y / size);
      if (rx < -1 || rx > 1 || ry < -1 || ry > 1) return null;
      const m = near[(ry + 1) * 3 + rx + 1];
      const lx = x - rx * size, ly = y - ry * size;
      if (m === hm) return hm.h[ly * size + lx];
      return m && m.has(lx, ly) ? m.h[ly * size + lx] : null;
    };
    const W = seg + 3; // samples -1 .. seg+1
    const grid = new Float32Array(W * W);
    for (let y = -1; y <= seg + 1; y++) {
      for (let x = -1; x <= seg + 1; x++) {
        grid[(y + 1) * W + x + 1] = known(x, y) ?? known(x - 1, y) ?? known(x, y - 1) ?? known(x - 1, y - 1) ?? hm.at(x, y);
      }
    }
    const H = (x, y) => grid[(y + 1) * W + x + 1];
    let k = 0;
    for (let y = 0; y <= seg; y++) {
      for (let x = 0; x <= seg; x++) {
        const h = H(x, y);
        pos[k * 3] = x;
        pos[k * 3 + 1] = y;
        pos[k * 3 + 2] = h;
        const nx = -(H(x + 1, y) - H(x - 1, y)) / 2, ny = -(H(x, y + 1) - H(x, y - 1)) / 2;
        const nl = Math.hypot(nx, ny, 1);
        nrm[k * 3] = nx / nl;
        nrm[k * 3 + 1] = ny / nl;
        nrm[k * 3 + 2] = 1 / nl;
        // texture layer from start height + range interpolated across the region corners
        const u = x / size, v = y / size;
        const start = lerp(lerp(sh[0], sh[2], u), lerp(sh[1], sh[3], u), v);
        const range = Math.max(0.01, lerp(lerp(hr[0], hr[2], u), lerp(hr[1], hr[3], u), v));
        // global metres, so the blend pattern runs on into the next region
        const gx = region.originX + x, gy = region.originY + y;
        const noise = (Math.sin(gx * 0.31 + gy * 0.17) + Math.sin(gx * 0.07 - gy * 0.23)) * 0.35;
        let layer = ((h - start) / range) * 4 + noise;
        layer = Math.max(0, Math.min(3, layer));
        const lo = Math.floor(layer), f = layer - lo;
        splat[k * 4 + lo] += 1 - f;
        if (lo < 3) splat[k * 4 + lo + 1] += f;
        k++;
      }
    }
    const idx = new Uint32Array(seg * seg * 6);
    let p = 0;
    for (let y = 0; y < seg; y++) {
      for (let x = 0; x < seg; x++) {
        const a = y * (seg + 1) + x, b = a + 1, c = a + seg + 1, d = c + 1;
        idx[p++] = a; idx[p++] = b; idx[p++] = d;
        idx[p++] = a; idx[p++] = d; idx[p++] = c;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute("splat", new THREE.BufferAttribute(splat, 4));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    this.ensureTerrainMaterial(n);
    if (n.terrain) {
      n.terrain.geometry.dispose();
      n.terrain.geometry = geo;
    } else {
      n.terrain = new THREE.Mesh(geo, n.terrainMat);
      n.terrain.name = "terrain";
      n.terrain.userData.terrain = true;
      n.group.add(n.terrain);
    }
    n.terrainVersion = hm.version;
  }

  terrainChanged(region) {
    this.markBusy();
    this.dirtyTerrainAround(this.regionNode(region));
  }

  // -------------------------------------------------------------------------
  // Objects
  // -------------------------------------------------------------------------
  key(region, localId) {
    return `${region.handle}:${localId}`;
  }

  objectAdded(region, obj) {
    this.markBusy();
    this.objectUpdated(region, obj, true);
  }

  objectUpdated(region, obj, isNew = false) {
    const key = this.key(region, obj.localId);
    let e = this.objects.get(key);
    if (!e) {
      e = { key, regionKey: String(region.handle), region, obj, group: new THREE.Group(), mesh: null, shapeKey: null, label: null, labelKey: null, children: new Set() };
      e.group.userData.entry = e;
      this.objects.set(key, e);
    }
    e.obj = obj;
    this.placeEntry(e);
    this.updateTransform(e, true);
    this.updateShape(e);
    this.updateLabel(e);
    if (obj.fullId) this.byFullId.set(obj.fullId, e);
    this.gfx?.track(e);
    this.particles?.set(key, obj.particles);
    // adopt orphans waiting for this parent
    if (isNew) {
      const kids = region.children.get(obj.localId);
      if (kids) for (const k of kids) {
        const ce = this.objects.get(this.key(region, k));
        if (ce) this.placeEntry(ce);
      }
    }
  }

  objectMoved(region, obj, teChanged) {
    const e = this.objects.get(this.key(region, obj.localId));
    if (!e) return;
    e.obj = obj;
    this.updateTransform(e, true);
    if (teChanged) {
      this.markBusy(); // new textures or PBR settings (a glTF override) to fetch
      e.shapeKey = null;
      this.updateShape(e);
    }
  }

  objectRemoved(region, obj) {
    const key = this.key(region, obj.localId);
    const e = this.objects.get(key);
    if (e) this.disposeEntry(key, e);
  }

  disposeEntry(key, e) {
    e.group.removeFromParent();
    this.gfx?.untrack(e);
    this.particles?.remove(key);
    if (this.byFullId.get(e.obj.fullId) === e) this.byFullId.delete(e.obj.fullId);
    this.hoverLabels.delete(e);
    this.disposeMesh(e);
    if (e.label) {
      e.label.userData.dispose?.();
      e.label.removeFromParent();
    }
    e.standIn?.removeFromParent();
    if (e.rig) {
      this.avatars.delete(e);
      // an avatar leaving across a border reappears in the next region: keep its body briefly
      if (e.obj.fullId) this.parkRig(e.obj.fullId, e.rig);
      else e.rig.dispose();
      e.rig = null;
    }
    this.objects.delete(key);
    if (this.selfEntry === e) this.selfEntry = null;
  }

  disposeMesh(e) {
    if (e.animMats) {
      for (const m of e.animMats) m.dispose();
      e.animMats = null;
      this.animated.delete(e);
    }
    if (!e.mesh) return;
    e.mesh.userData.unbind?.();
    e.mesh.removeFromParent();
    e.mesh.geometry?.dispose();
    e.mesh = null;
  }

  parentEntry(e) {
    const p = e.obj.parentId;
    if (!p) return null;
    return this.objects.get(this.key(e.region, p)) || null;
  }

  placeEntry(e) {
    const n = this.regionNode(e.region);
    const parent = this.parentEntry(e);
    let target = n.group;
    e.attachPoint = 0;
    if (e.obj.parentId && parent) {
      if (parent.obj.pcode === PCODE_AVATAR) {
        const ap = attachmentPointFromState(e.obj.state);
        e.attachPoint = ap;
        // our HUDs go to the screen; the simulator shouldn't send anyone else's
        if (isHudPoint(ap)) target = parent.obj.fullId === this.agent.agentId ? this.hudPoint(ap) : this.hudHidden;
        else target = this.attachGroup(parent, ap);
      } else target = parent.group;
    } else if (e.obj.parentId && !parent) {
      target = n.group; // orphan for now
      e.orphan = true;
    }
    if (e.group.parent !== target) {
      target.add(e.group);
      this.refreshHudSides(e);
    }
    // Draw distance is decided per link set by its root (cullObjects only visits roots). A
    // child that arrived before its root was culled as a loose object at its offset; drop
    // that, or it stays hidden after adoption.
    if (e.obj.parentId && parent) e.culled = false;
    e.group.visible = !(e.obj.parentId && !parent) && !e.culled;
    // an avatar with a parent sits on that object (see AvatarRig.setSeated)
    if (e.obj.pcode === PCODE_AVATAR) e.rig?.setSeated(!!e.obj.parentId);
  }

  /**
   * HUD prims are drawn one-sided and in-world prims two-sided (see setFaces): a linkset
   * that moves between the two (built before its root or avatar arrived, attached from
   * the ground) is rebuilt, children too, since their parents decide where they are.
   */
  refreshHudSides(e) {
    const stack = [e];
    while (stack.length) {
      const x = stack.pop();
      if (x.mesh && x.builtForHud !== undefined && x.builtForHud !== this.isHud(x) && x.obj.pcode !== PCODE_AVATAR) {
        x.shapeKey = null;
        this.updateShape(x);
      }
      for (const k of x.region.children.get(x.obj.localId) || []) {
        const c = this.objects.get(this.key(x.region, k));
        if (c) stack.push(c);
      }
    }
  }

  attachGroup(avatarEntry, ap) {
    if (avatarEntry.rig) return avatarEntry.rig.attachmentGroup(ap);
    avatarEntry.attach ??= new Map();
    let g = avatarEntry.attach.get(ap);
    if (!g) {
      g = new THREE.Group();
      const off = ATTACH_POINTS[ap] || [0, 0, 0];
      g.position.set(off[0], off[1], off[2]);
      avatarEntry.group.add(g);
      avatarEntry.attach.set(ap, g);
    }
    return g;
  }

  updateTransform(e, fromNetwork) {
    const o = e.obj;
    if (!o.position) return;
    e.basePos = o.position.slice();
    e.vel = o.velocity && Math.hypot(...o.velocity) > 0.001 ? o.velocity.slice() : null;
    e.omega = o.angularVelocity && Math.hypot(...o.angularVelocity) > 0.0001 && !o.parentId ? o.angularVelocity.slice() : null;
    e.updatedAt = performance.now();
    e.group.position.set(o.position[0], o.position[1], o.position[2]);
    if (o.rotation) e.group.quaternion.set(o.rotation[0], o.rotation[1], o.rotation[2], o.rotation[3]);
    e.baseQuat = e.group.quaternion.clone();
    if (e.mesh && o.scale && !e.rigged) e.mesh.scale.set(o.scale[0] || 0.01, o.scale[1] || 0.01, o.scale[2] || 0.01);
    // our avatar: the object in the region we're in (during a crossing the
    // old region still updates the copy it's about to remove)
    if (o.pcode === PCODE_AVATAR && o.fullId === this.agent.agentId && (!this.selfEntry || e.region === this.agent.region)) this.selfEntry = e;
    void fromNetwork;
  }

  // ---- geometry --------------------------------------------------------------
  shapeKeyOf(o) {
    const te = o.textureEntry?.faces?.slice(0, 9).map((f) => `${f.textureId}${f.color.join()}${f.repeatU},${f.repeatV},${f.offsetU},${f.offsetV},${f.rotation},${f.fullbright},${f.texGen},${f.materialId}`).join("|");
    // glTF materials and their per-face overrides change how faces draw too
    const gltf = o.extra?.renderMaterials?.map((r) => `${r.face}:${r.id}`).join(",") || "";
    // a texture animation draws its faces with untransformed UVs (see setFaces)
    const anim = o.textureAnim ? `${o.textureAnim.face}` : "";
    return JSON.stringify([o.pcode, o.volume, o.extra?.sculpt, te, gltf, o.gltfOverrideVersion || 0, anim]);
  }

  /**
   * The glTF material of face `fi` with its override applied, or null when
   * the face has none (or it failed to load). While the material asset is
   * loading the face draws its legacy texture; the object is rebuilt when it
   * arrives.
   */
  gltfFor(e, fi) {
    if (!this.pbrOn) return null; // Settings → 3D graphics → PBR materials
    const rm = e.obj.extra?.renderMaterials;
    if (!rm?.length) return null;
    const r = rm.find((x) => x.face === fi);
    if (!r || !r.id || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(r.id)) return null;
    const base = this.gltf.peek(r.id);
    if (base === undefined) {
      this.gltf.get(r.id).then((m) => m && this.rebuildSoon(e));
      return null;
    }
    if (!base) return null;
    return applyOverride(base, e.obj.gltfOverrides?.get(fi));
  }

  /** Rebuild an object's faces on the next frame (coalesces many material arrivals). */
  rebuildSoon(e) {
    this.pendingShapes.add(e);
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      const list = [...this.pendingShapes];
      this.pendingShapes.clear();
      for (const x of list) {
        if (!this.objects.has(x.key)) continue;
        x.shapeKey = null;
        this.updateShape(x);
      }
    }, 50);
  }

  updateShape(e) {
    const o = e.obj;
    if (o.pcode === PCODE_AVATAR) {
      this.buildAvatar(e);
      return;
    }
    const k = this.shapeKeyOf(o);
    if (k === e.shapeKey) return;
    e.shapeKey = k;
    if (o.pcode === PCODE_PRIM) {
      const sculpt = o.extra?.sculpt;
      if (sculpt && sculpt.type === SCULPT_MESH) this.buildMesh(e, sculpt.textureId);
      else if (sculpt && sculpt.textureId) this.buildSculpt(e, sculpt);
      else this.buildPrim(e);
    } else if (o.pcode === PCODE_TREE || o.pcode === PCODE_NEW_TREE || o.pcode === PCODE_GRASS) {
      this.buildTree(e);
    }
  }

  buildPrim(e) {
    const faces = generatePrim(e.obj.volume, 1);
    this.setFaces(e, faces, false);
  }

  buildSculpt(e, sculpt) {
    // placeholder sphere until the sculpt map arrives
    const shapeKey = e.shapeKey;
    this.assets.texture(sculpt.textureId, {
      keepPixels: true,
      priority: 20,
      anchor: this.anchorOf(e),
      onReady: (te) => {
        if (e.shapeKey !== shapeKey || !this.objects.has(e.key)) return;
        if (!te.pixels) {
          this.buildPrim(e);
          return;
        }
        const faces = generateSculpt(te.pixels, te.width, te.height, sculpt.type, sculpt.mirror, sculpt.invert);
        this.setFaces(e, faces, false);
      },
    });
  }

  async buildMesh(e, meshId) {
    const shapeKey = e.shapeKey;
    const dist = this.distanceTo(e);
    const r = await this.assets.mesh(meshId, Math.round(dist), this.anchorOf(e));
    if (e.shapeKey !== shapeKey || !this.objects.has(e.key)) return;
    if (!r || !r.faces?.length) {
      // Like the desktop viewer: a mesh that can't be loaded is not drawn
      // (no prim stand-in, which would show as a misleading sphere or disc).
      this.disposeMesh(e);
      return;
    }
    e.rigged = !!r.skin;
    const faces = r.faces.map((f) => f || { positions: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0) });
    this.setFaces(e, faces, true, r.skin);
    // a rigged mesh body hides the stand-in figure
    if (e.rigged) {
      const av = this.avatarOf(e);
      if (av) {
        av.hasRigged = true;
        if (av.standIn) av.standIn.visible = false;
      }
    }
  }

  avatarOf(e) {
    let cur = e;
    for (let i = 0; i < 4 && cur; i++) {
      if (cur.obj.pcode === PCODE_AVATAR) return cur;
      cur = this.parentEntry(cur);
    }
    return null;
  }

  buildTree(e) {
    // simple tree stand-in: trunk + crown
    this.disposeMesh(e);
    const g = new THREE.Group();
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.12, 1, 8), this.simpleMat(0x5b4030));
    trunk.rotation.x = Math.PI / 2;
    const crown = new THREE.Mesh(new THREE.ConeGeometry(0.45, 0.9, 10), this.simpleMat(0x2f6b33));
    crown.rotation.x = Math.PI / 2;
    crown.position.z = 0.45;
    g.add(trunk, crown);
    const s = e.obj.scale || [1, 1, 1];
    g.scale.set(s[0], s[1], s[2]);
    e.mesh = g;
    e.mesh.geometry = { dispose() {} };
    e.group.add(g);
  }

  simpleMat(color) {
    const k = `simple:${color}`;
    let m = this.materials.get(k);
    if (!m) {
      m = new THREE.MeshStandardMaterial({ color, roughness: 0.9 });
      this.materials.set(k, m);
    }
    return m;
  }

  /** Build a multi-material mesh from per-face geometry and the object's texture entry. */
  setFaces(e, faces, isMesh, skin) {
    const o = e.obj;
    const te = o.textureEntry;
    // Which faces are drawn, then typed arrays of exactly the right size that
    // the geometry uses as they are (no intermediate JS arrays: those took
    // twice the memory and, held by closures, were never freed).
    const parts = [];
    let nv = 0, ni = 0, allNormals = true;
    faces.forEach((f, fi) => {
      if (!f || !f.indices.length) return;
      const face = te?.faces?.[fi] || te?.faces?.[0];
      // a glTF material replaces the face's legacy texture, colour and texture transform
      const pbr = this.gltfFor(e, fi);
      if (pbr) {
        if (pbr.alphaMode !== GLTF_ALPHA.OPAQUE && pbr.baseColor[3] <= 0.001) return; // fully transparent
      } else if (face && face.color[3] <= 0.001) return; // fully transparent face
      // llSetTextureAnim: these faces get their texture transform per frame in the shader
      const animated = !pbr && !!o.textureAnim && (o.textureAnim.face < 0 || o.textureAnim.face === fi);
      parts.push({ f, fi, face, pbr, animated });
      nv += f.positions.length / 3;
      ni += f.indices.length;
      if (!f.normals) allNormals = false;
    });
    const pos = new Float32Array(nv * 3);
    const nrm = allNormals && isMesh ? new Float32Array(nv * 3) : null;
    const uv = new Float32Array(nv * 2);
    const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
    const sIdx = skin ? new Uint16Array(nv * 4) : null;
    const sWgt = skin ? new Float32Array(nv * 4) : null;
    const groups = [];
    let vbase = 0, ibase = 0;
    for (const { f, fi, face, pbr, animated } of parts) {
      const pbrT = pbr?.transforms[SLOT.BASE];
      const start = ibase;
      const n = f.positions.length / 3;
      // texture transform baked into UVs
      const rot = face?.rotation || 0;
      const cs = Math.cos(rot), sn = Math.sin(rot);
      const ru = face?.repeatU ?? 1, rv = face?.repeatV ?? 1;
      const ou = face?.offsetU ?? 0, ov = face?.offsetV ?? 0;
      // planar mapping replaces the face's own UVs (before the texture transform)
      let planarNormals = null;
      const sc = o.scale || [1, 1, 1];
      if (face?.texGen === TEXGEN_PLANAR) {
        planarNormals = f.normals;
        if (!planarNormals) {
          const g = new THREE.BufferGeometry();
          g.setAttribute("position", new THREE.BufferAttribute(f.positions, 3));
          g.setIndex(new THREE.BufferAttribute(f.indices, 1));
          g.computeVertexNormals();
          planarNormals = g.attributes.normal.array;
        }
      }
      pos.set(f.positions.subarray ? f.positions.subarray(0, n * 3) : f.positions.slice(0, n * 3), vbase * 3);
      if (nrm) nrm.set(f.normals.subarray ? f.normals.subarray(0, n * 3) : f.normals.slice(0, n * 3), vbase * 3);
      for (let i = 0; i < n; i++) {
        const uvAt = (vbase + i) * 2;
        let u0 = f.uvs[i * 2], v0 = f.uvs[i * 2 + 1];
        if (planarNormals) {
          // normal as rendered (scaled object), back in object axes
          let nx = planarNormals[i * 3] / (sc[0] || 1), ny = planarNormals[i * 3 + 1] / (sc[1] || 1), nz = planarNormals[i * 3 + 2] / (sc[2] || 1);
          const l = Math.hypot(nx, ny, nz) || 1;
          [u0, v0] = planarUV(f.positions[i * 3] * sc[0], f.positions[i * 3 + 1] * sc[1], f.positions[i * 3 + 2] * sc[2], nx / l, ny / l, nz / l);
        }
        if (animated) {
          uv[uvAt] = u0;
          uv[uvAt + 1] = v0;
          continue;
        }
        if (pbrT) {
          const [tu, tv] = gltfTransformUV(u0, v0, pbrT);
          uv[uvAt] = tu;
          uv[uvAt + 1] = tv;
          continue;
        }
        let u = u0 - 0.5, v = v0 - 0.5;
        const uu = u * cs + v * sn, vv = -u * sn + v * cs;
        uv[uvAt] = uu * ru + 0.5 + ou;
        uv[uvAt + 1] = vv * rv + 0.5 + ov;
      }
      if (skin) {
        const at = vbase * 4;
        for (let i = 0; i < n * 4; i++) {
          sIdx[at + i] = f.skinIndex ? f.skinIndex[i] : 0;
          sWgt[at + i] = f.skinWeight ? f.skinWeight[i] : i % 4 === 0 ? 1 : 0;
        }
      }
      for (let i = 0; i < f.indices.length; i++) idx[ibase + i] = f.indices[i] + vbase;
      ibase += f.indices.length;
      groups.push({ start, count: f.indices.length, face: fi, faceData: face, pbr, animated });
      vbase += n;
    }
    this.disposeMesh(e);
    e.hasBom = groups.some((g) => BOM_TEXTURES[g.pbr ? g.pbr.tex[SLOT.BASE] : g.faceData?.textureId]);
    e.numFaces = faces.length;
    const av0 = this.avatarOf(e);
    if (av0?.rig) this.scheduleBomVisibility(av0);
    if (!groups.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    if (nrm) geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    else geo.computeVertexNormals();
    const mats = [];
    // On the HUD the desktop viewer draws prims one-sided too: the back of a flat
    // panel (often a mirrored copy of its front, or one turned away to hide it) isn't seen
    const hud = this.isHud(e);
    e.builtForHud = hud;
    const oneSided = isMesh || hud;
    groups.forEach((g, gi) => {
      geo.addGroup(g.start, g.count, gi);
      mats.push(g.pbr ? this.pbrMaterial(g.pbr, g.faceData, e, oneSided) : g.animated ? this.animatedMaterial(g.faceData, e, oneSided) : this.faceMaterial(g.faceData, e, oneSided));
    });
    geo.computeBoundingSphere();
    const av = skin ? this.avatarOf(e) : null;
    let mesh;
    if (skin && av?.rig) {
      // Rigged mesh driven by the avatar's animated skeleton
      geo.setAttribute("skinIndex", new THREE.BufferAttribute(sIdx, 4));
      geo.setAttribute("skinWeight", new THREE.BufferAttribute(sWgt, 4));
      mesh = av.rig.bindRigged(geo, mats, skin, e.key);
      mesh.userData.entry = e;
      mesh.userData.faceMap = groups.map((g) => g.face);
      mesh.userData.faceData = groups.map((g) => (g.pbr || g.animated ? null : g.faceData)); // animated faces have untransformed UVs
      e.riggedParent = av;
      e.group.visible = false;
      e.mesh = mesh;
      mesh.userData.dispose = () => geo.dispose();
      return;
    }
    mesh = new THREE.Mesh(geo, mats);
    mesh.userData.entry = e;
    mesh.userData.faceMap = groups.map((g) => g.face);
    mesh.userData.faceData = groups.map((g) => (g.pbr || g.animated ? null : g.faceData)); // animated faces have untransformed UVs
    if (skin && skin.bindShape) {
      // Rigged: vertices are in avatar (skeleton) space. Draw in bind pose with
      // the pelvis on the avatar's position.
      const m = new THREE.Matrix4().fromArray(skin.bindShape);
      let pelvis = new THREE.Vector3(0, 0, 1.067);
      const pi = skin.jointNames.indexOf("mPelvis");
      if (pi >= 0 && skin.inverseBind[pi]) {
        const inv = new THREE.Matrix4().fromArray(skin.inverseBind[pi]).invert();
        pelvis = new THREE.Vector3().setFromMatrixPosition(inv);
      }
      m.premultiply(new THREE.Matrix4().makeTranslation(-pelvis.x, -pelvis.y, -pelvis.z));
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(m);
      (av ? av.group : e.group).add(mesh);
      e.riggedParent = av;
      e.group.visible = false;
    } else {
      const s = o.scale || [1, 1, 1];
      mesh.scale.set(s[0] || 0.01, s[1] || 0.01, s[2] || 0.01);
      e.group.add(mesh);
    }
    e.mesh = mesh;
    mesh.userData.dispose = () => geo.dispose();
  }

  /**
   * Material for one face. Alpha handling follows the desktop viewer: a legacy
   * material's diffuse alpha mode wins (none / blend / mask with its cutoff);
   * without one, a texture with alpha is masked when its alpha is almost
   * binary and blended otherwise. Mesh is drawn single-sided like there;
   * generated prims stay double-sided.
   */
  faceMaterial(face, e, isMesh = false, ignoreBom = false) {
    const texId = face?.textureId || DEFAULT_TEXTURE;
    const bom = BOM_TEXTURES[texId];
    if (bom && !ignoreBom) return this.bomMaterial(bom, face, e, isMesh);
    const color = face?.color || [1, 1, 1, 1];
    const fullbright = !!face?.fullbright;
    const shiny = face?.shiny || 0;
    const matId = face?.materialId && face.materialId !== "00000000-0000-0000-0000-000000000000" ? face.materialId : "";
    const key = `${texId}|${color.map((c) => c.toFixed(3)).join(",")}|${fullbright}|${shiny}|${matId}|${isMesh ? 1 : 2}`;
    let entry = this.materials.get(key);
    if (entry) return entry;
    const params = {
      color: new THREE.Color(color[0], color[1], color[2]).convertSRGBToLinear(),
      side: isMesh ? THREE.FrontSide : THREE.DoubleSide,
      transparent: color[3] < ALPHA_EPS,
      opacity: color[3],
      depthWrite: color[3] >= ALPHA_EPS,
    };
    const mat = fullbright
      ? new THREE.MeshBasicMaterial(params)
      : new THREE.MeshStandardMaterial({ ...params, roughness: [0.85, 0.55, 0.35, 0.15][shiny], metalness: shiny ? 0.15 : 0 });
    const t = this.assets.texture(texId, { priority: Math.round(this.distanceTo(e)), anchor: this.anchorOf(e) });
    mat.map = t.texture;
    let tex = t.state === "ready" ? t : null;
    let legacy = matId ? this.legacyMaterials.peek(matId) : null;
    const apply = () => {
      const media = this.media?.id === texId ? this.media.texture : null;
      const blanked = this.textureOverride; // RLV @camtextures
      if (blanked) mat.map = blanked.texture;
      else if (media) mat.map = media;
      else if (tex) mat.map = tex.texture;
      else mat.map = t.texture;
      const faceAlpha = color[3] < ALPHA_EPS;
      let mode = media ? ALPHA_MODE.NONE : tex?.alpha === "blend" ? ALPHA_MODE.BLEND : tex?.alpha === "mask" ? ALPHA_MODE.MASK : ALPHA_MODE.NONE;
      let cutoff = 0.5;
      if (legacy && !media) {
        mode = tex && tex.alpha === "none" ? ALPHA_MODE.NONE : legacy.alphaMode;
        cutoff = legacy.alphaCutoff;
      }
      mat.alphaTest = mode === ALPHA_MODE.MASK ? Math.max(0.001, cutoff) : 0;
      mat.transparent = faceAlpha || mode === ALPHA_MODE.BLEND;
      mat.depthWrite = !mat.transparent;
      setShadowMask(mat, mat.transparent);
      // "none" and "emissive" ignore the texture's alpha: opaque, no alpha test
      mat.needsUpdate = true;
    };
    apply();
    let byTex = this.materialsByTexture.get(texId);
    if (!byTex) this.materialsByTexture.set(texId, (byTex = new Set()));
    byTex.add(apply);
    if (!tex) {
      this.assets.texture(texId, {
        onReady: (te) => {
          tex = te;
          apply();
        },
      });
    }
    if (matId && legacy === undefined) {
      this.legacyMaterials.get(matId).then((m) => {
        legacy = m;
        apply();
      });
    }
    this.materials.set(key, mat);
    return mat;
  }

  /**
   * A face with a texture animation: its own material (shared ones can't
   * move independently) that samples the face's texture through a UV matrix
   * set every frame. It follows the shared material for the texture as it
   * loads and for alpha.
   */
  animatedMaterial(face, e, isMesh) {
    const base = this.faceMaterial(face, e, isMesh);
    const m = base.isMeshBasicMaterial ? new THREE.MeshBasicNodeMaterial() : new THREE.MeshStandardNodeMaterial({ roughness: base.roughness, metalness: base.metalness });
    m.side = base.side;
    m.opacity = base.opacity;
    const mtx = uniform(new THREE.Matrix3());
    const tex = tslTexture(base.map, mtx.mul(vec3(uvNode(), 1)).xy);
    m.colorNode = tex.mul(vec4(base.color.r, base.color.g, base.color.b, 1));
    m.userData.anim = { base, tex, mtx, face };
    this.syncAnimated(m);
    (e.animMats ??= []).push(m);
    e.animStart ??= performance.now();
    this.animated.add(e);
    return m;
  }

  syncAnimated(m) {
    const { base, tex } = m.userData.anim;
    if (tex.value !== base.map) tex.value = base.map;
    if (m.transparent !== base.transparent || m.alphaTest !== base.alphaTest) {
      m.transparent = base.transparent;
      m.depthWrite = base.depthWrite;
      m.alphaTest = base.alphaTest;
      m.needsUpdate = true;
    }
  }

  animateTextures(e, now) {
    const a = e.obj.textureAnim;
    if (!a || !e.animMats) return;
    if (e.animKey !== JSON.stringify(a)) {
      // a new llSetTextureAnim starts from its first frame
      e.animKey = JSON.stringify(a);
      e.animStart = now;
    }
    const fr = textureAnimFrame(a, (now - e.animStart) / 1000);
    for (const m of e.animMats) {
      this.syncAnimated(m);
      const f = m.userData.anim.face || {};
      const offS = fr.offS ?? f.offsetU ?? 0, offT = fr.offT ?? f.offsetV ?? 0;
      const sS = fr.scaleS ?? f.repeatU ?? 1, sT = fr.scaleT ?? f.repeatV ?? 1;
      const rot = fr.rot ?? f.rotation ?? 0;
      // the transform setFaces bakes, as a matrix: translate(off + 0.5) scale rotate(-rot) translate(-0.5)
      const cs = Math.cos(rot), sn = Math.sin(rot);
      m.userData.anim.mtx.value.set(
        sS * cs, sS * sn, -0.5 * sS * (cs + sn) + offS + 0.5,
        -sT * sn, sT * cs, -0.5 * sT * (cs - sn) + offT + 0.5,
        0, 0, 1,
      );
    }
  }

  /**
   * Parcel media: a playing video replaces the parcel's media texture on every
   * face that uses it (null puts the texture back).
   */
  setMediaTexture(textureId, video) {
    if (this.media) {
      const old = this.media;
      this.media = null;
      for (const fn of this.materialsByTexture.get(old.id) || []) fn();
      old.texture.dispose();
    }
    if (video) {
      const texture = new THREE.VideoTexture(video);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = true; // like the decoded textures (rows flipped in the worker): v = 0 is the bottom
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      this.media = { id: textureId, texture };
    }
    for (const fn of this.materialsByTexture.get(textureId) || []) fn();
  }

  /**
   * Bakes on Mesh, as in the desktop viewer: on an object worn by an avatar
   * (not a HUD) the face shows that avatar's bake, or the default texture
   * while the bake is missing; anywhere else the placeholder id is fetched
   * as an ordinary texture.
   */
  bomMaterial(bake, face, e, isMesh, gltf = null) {
    const av = this.avatarOf(e);
    const worn = av && av !== e && !(e.attachPoint && e.attachPoint >= 31 && e.attachPoint <= 38);
    if (!worn) return gltf ? this.pbrMaterial(gltf, face, e, isMesh, true) : this.faceMaterial(face, e, isMesh, true);
    // the face's alpha mode decides how the bake's alpha (alpha layers) draws:
    // its glTF material, or else its legacy material
    const gAlpha = gltf ? { mode: [ALPHA_MODE.NONE, ALPHA_MODE.BLEND, ALPHA_MODE.MASK][gltf.alphaMode], cutoff: gltf.alphaCutoff } : null;
    const color = gltf ? gltf.baseColor : face?.color || [1, 1, 1, 1];
    const faceAlpha = gltf ? gltf.alphaMode === GLTF_ALPHA.BLEND && color[3] < ALPHA_EPS : color[3] < ALPHA_EPS;
    const matId = !gltf && face?.materialId && face.materialId !== "00000000-0000-0000-0000-000000000000" ? face.materialId : "";
    const side = gltf?.doubleSided || !isMesh ? THREE.DoubleSide : THREE.FrontSide;
    const key = `bom|${av.key}|${bake}|${color.map((c) => c.toFixed(3)).join(",")}|${side}|${matId}|${gAlpha ? `${gAlpha.mode}:${gAlpha.cutoff}` : ""}`;
    let mat = this.materials.get(key);
    if (mat) return mat;
    mat = new THREE.MeshStandardMaterial({
      color: gltf ? new THREE.Color(color[0], color[1], color[2]) : new THREE.Color(color[0], color[1], color[2]).convertSRGBToLinear(),
      side,
      roughness: 0.8,
      transparent: faceAlpha,
      opacity: faceAlpha ? color[3] : 1,
    });
    mat.userData.faceAlpha = faceAlpha;
    if (gAlpha) mat.userData.bomAlpha = gAlpha;
    else if (matId) {
      const legacy = this.legacyMaterials.peek(matId);
      if (legacy) mat.userData.bomAlpha = { mode: legacy.alphaMode, cutoff: legacy.alphaCutoff };
      else if (legacy === undefined) {
        this.legacyMaterials.get(matId).then((m) => {
          if (!m) return;
          mat.userData.bomAlpha = { mode: m.alphaMode, cutoff: m.alphaCutoff };
          av.rig?.refreshBom(bake, mat);
        });
      }
    }
    this.materials.set(key, mat);
    if (av.rig) av.rig.bindBom(bake, mat, () => this.assets.texture(IMG_DEFAULT, { priority: 5 }));
    else mat.visible = false; // the rig is still loading; the face is rebuilt when it is ready
    return mat;
  }

  /**
   * A face with a glTF material (base colour texture and factor, metallic /
   * roughness, emissive, alpha mode and cutoff, double sided, normal map).
   * The normal and metallic-roughness maps are data, so they are read as
   * linear textures (assets.texture's `linear`).
   */
  pbrMaterial(m, face, e, isMesh, ignoreBom = false) {
    const baseTex = m.tex[SLOT.BASE];
    const bom = baseTex && BOM_TEXTURES[baseTex];
    if (bom && !ignoreBom) return this.bomMaterial(bom, face, e, isMesh, m);
    const key = `gltf|${JSON.stringify(m)}|${isMesh ? 1 : 2}`;
    let mat = this.materials.get(key);
    if (mat) return mat;
    const blend = m.alphaMode === GLTF_ALPHA.BLEND;
    const mask = m.alphaMode === GLTF_ALPHA.MASK;
    mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(m.baseColor[0], m.baseColor[1], m.baseColor[2]), // glTF factors are linear
      opacity: blend || mask ? m.baseColor[3] : 1,
      transparent: blend,
      depthWrite: !blend,
      alphaTest: mask ? Math.max(0.001, m.alphaCutoff) : 0,
      side: m.doubleSided || !isMesh ? THREE.DoubleSide : THREE.FrontSide,
      metalness: m.metallic,
      roughness: m.roughness,
      emissive: new THREE.Color(m.emissive[0], m.emissive[1], m.emissive[2]),
      envMap: this.pbrEnvironment(),
    });
    const prio = Math.round(this.distanceTo(e));
    const bind = (id, slot, linear = false) => {
      if (!id) return;
      const t = this.assets.texture(id, { priority: prio, anchor: this.anchorOf(e), linear });
      const set = (tex) => {
        // a normal map is put on once it has loaded: the grey placeholder would tilt every normal
        if (slot === "normalMap" && t.state !== "ready") return;
        if (slot === "mr") {
          mat.roughnessMap = tex; // glTF: roughness in green, metalness in blue, as three.js reads them
          mat.metalnessMap = tex;
        } else mat[slot] = tex;
        mat.needsUpdate = true;
      };
      set(t.texture);
      if (t.state !== "ready") this.assets.texture(id, { onReady: (te) => set(te.texture), linear });
    };
    bind(baseTex, "map");
    bind(m.tex[SLOT.MR], "mr", true);
    bind(m.tex[SLOT.NORMAL], "normalMap", true);
    bind(m.tex[SLOT.EMISSIVE], "emissiveMap");
    if (m.tex[SLOT.EMISSIVE] && !m.emissive.some((c) => c > 0)) mat.emissive.set(0, 0, 0);
    this.materials.set(key, mat);
    return mat;
  }

  /** A soft, uniform sky for metallic glTF surfaces to reflect (the scene has no environment map). */
  pbrEnvironment() {
    if (!this.envTex) {
      const w = 8, h = 4;
      const data = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) data.set([176, 186, 200, 255], i * 4);
      this.envTex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
      this.envTex.mapping = THREE.EquirectangularReflectionMapping;
      this.envTex.colorSpace = THREE.SRGBColorSpace;
      this.envTex.needsUpdate = true;
    }
    return this.envTex;
  }

  /**
   * Hide system body parts whose bake an attachment shows through Bakes on
   * Mesh (root and child prims of every attachment count).
   */
  scheduleBomVisibility(av) {
    clearTimeout(av.bomTimer);
    av.bomTimer = setTimeout(() => {
      const used = new Set();
      for (const c of this.objects.values()) {
        if (c === av || !c.obj.parentId || this.avatarOf(c) !== av) continue;
        if (c.attachPoint >= 31 && c.attachPoint <= 38) continue;
        for (const f of c.obj.textureEntry?.faces || []) {
          const b = BOM_TEXTURES[f.textureId];
          if (b) used.add(b);
        }
      }
      av.rig?.setBomHidden(used);
    }, 50);
  }

  // ---- avatars -------------------------------------------------------------
  buildAvatar(e) {
    e.isSelf = e.obj.fullId === this.agent.agentId;
    if (this.character.skeleton && !e.rig) {
      // System avatar: skeleton + skinned body; replaces the stand-in.
      // Crossing a region border, an avatar becomes a new object in the next
      // region: carry on with the body it had (skin, clothes, the animation in
      // progress) so the crossing is seamless, rather than a grey new one.
      const carried = this.takeRig(e);
      e.rig = carried || new AvatarRig(this.character, this.assets);
      e.group.add(e.rig.root);
      e.rig.setSeated(!!e.obj.parentId);
      this.avatars.add(e);
      if (e.standIn) {
        e.standIn.removeFromParent();
        e.standIn = null;
      }
      if (!carried) {
        this.applyAppearance(e.obj.fullId);
        this.applyAnimations(e.obj.fullId);
      }
      // move existing attachments onto the skeleton and re-bind rigged meshes
      for (const c of this.objects.values()) {
        if (c === e || this.avatarOf(c) !== e) continue;
        this.placeEntry(c);
        if (c.rigged || c.hasBom) {
          c.shapeKey = null;
          this.updateShape(c);
        }
      }
    }
    if (e.rig) {
      e.rig.setBodySize(e.obj.scale);
      return;
    }
    if (!e.standIn) {
      e.standIn = makeStandIn();
      const h = e.obj.scale?.[2] || 1.9;
      e.standIn.scale.setScalar(h / 1.9);
      e.group.add(e.standIn);
      if (e.hasRigged) e.standIn.visible = false;
    }
  }

  /**
   * The body of this avatar's previous object, if it has one: the copy still
   * in the region it's leaving (hidden now; that region removes it shortly),
   * or one put aside when that copy was removed first (see parkRig).
   */
  takeRig(e) {
    const id = e.obj.fullId;
    for (const prev of this.avatars) {
      if (prev === e || prev.obj.fullId !== id || !prev.rig) continue;
      const rig = prev.rig;
      prev.rig = null;
      this.avatars.delete(prev);
      prev.group.visible = false;
      if (this.selfEntry === prev) this.selfEntry = null;
      return rig;
    }
    const parked = this.parkedRigs?.get(id);
    if (!parked) return null;
    clearTimeout(parked.timer);
    this.parkedRigs.delete(id);
    return parked.rig;
  }

  /** Keep a removed avatar's body for a moment, in case it reappears across a region border. */
  parkRig(fullId, rig) {
    this.parkedRigs ??= new Map();
    rig.root.removeFromParent();
    const old = this.parkedRigs.get(fullId);
    if (old) {
      clearTimeout(old.timer);
      old.rig.dispose();
    }
    const timer = setTimeout(() => {
      this.parkedRigs.delete(fullId);
      rig.dispose();
    }, 3000);
    this.parkedRigs.set(fullId, { rig, timer });
  }

  avatarEntry(fullId) {
    // during a crossing the newest object (the region it's entering) is the one that counts
    let found = null;
    for (const e of this.avatars) if (e.obj.fullId === fullId) found = e;
    return found;
  }

  applyAppearance(fullId) {
    this.markBusy();
    const e = this.avatarEntry(fullId);
    const app = this.agent.appearances?.get(fullId);
    if (!e || !app) return;
    const table = this.character.shapes;
    const i = table ? table.transmitted.indexOf(11000) : -1;
    if (i >= 0 && app.params && i < app.params.length) app.paramVersion = app.params[i]; // range 0..255 = one step per byte
    e.rig.setShape(app.params?.length ? Uint8Array.from(app.params) : null, this.hoverOf(fullId));
    e.rig.setBakes(app.bakes, (name, id) => this.agent.bakeUrl?.(fullId, name, id) || null);
  }

  /** An avatar's hover height; our own is the one on the slider, which the grid's answer may lag behind. */
  hoverOf(fullId) {
    return (fullId === this.agent.agentId ? this.agent.currentHover : this.agent.appearances?.get(fullId)?.hover) || 0;
  }

  /** Our own hover height changed. */
  applyHover() {
    const rig = this.avatarEntry(this.agent.agentId)?.rig;
    if (!rig) return;
    rig.hover = this.hoverOf(this.agent.agentId);
    rig.place();
  }

  /** Local shape preview for one avatar (does not change what others see). */
  previewShape(fullId, bytes) {
    const e = this.avatarEntry(fullId);
    if (!e) return false;
    e.rig.setShape(bytes, this.hoverOf(fullId));
    return true;
  }

  applyAnimations(fullId) {
    const e = this.avatarEntry(fullId);
    if (!e) return;
    let ids = this.agent.animations?.get(fullId) || [];
    // our own avatar: default motions the AO replaced aren't played (as in Firestorm)
    if (fullId === this.agent.agentId && this.agent.ao) ids = ids.filter((id) => !this.agent.ao.isOverridden(id));
    e.rig.setAnimations(ids);
  }

  updateLabel(e) {
    const o = e.obj;
    let lines = null, color = "#ffffff", bg = "rgba(0,0,0,0.45)", z = 0, hover = false;
    const rlv = this.agent.rlv;
    if (o.pcode === PCODE_AVATAR) {
      let name = o.name || this.agent.nameOf(o.fullId);
      let title = o.title;
      // RLV @shownames: anonymous; @shownametags: no tag at all
      if (rlv && o.fullId !== this.agent.agentId && rlv.hideNames(o.fullId)) {
        name = anonymName(o.fullId);
        title = "";
      }
      lines = title ? [title, name] : [name];
      z = 1.15;
      if (!this.settings.showOwnName && o.fullId === this.agent.agentId) lines = null;
      if (rlv && o.fullId !== this.agent.agentId && rlv.restricted("shownametags", o.fullId)) lines = null;
    } else if (o.text && this.settings.showHoverText !== false && (!rlv || rlv.canSeeHoverText(this.rootOf(e).obj.fullId, this.isHud(e)))) {
      const c = o.textColor || [1, 1, 1, 1];
      // alpha 0 (llSetText(..., 0.0)) is invisible text, as in the desktop viewers
      if (c[3] > 0.02) {
        lines = o.text.split("\n").slice(0, 6);
        color = `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${Math.max(0.35, c[3])})`;
        bg = null;
        hover = !this.isHud(e);
        // a HUD is a fraction of the screen tall: the text sits just above it.
        // In the world placeHoverLabel puts it straight above the prim instead.
        z = (o.scale?.[2] || 0.5) / 2 + (hover ? 0.25 : 0.02);
      }
    }
    const lk = lines ? lines.join("\n") + color + hover : null;
    if (lk === e.labelKey) return;
    e.labelKey = lk;
    if (e.label) {
      e.label.userData.dispose?.();
      e.label.removeFromParent();
      e.label = null;
    }
    this.hoverLabels.delete(e);
    if (!lines || !lines.some((l) => l.trim())) return;
    e.label = makeLabel(lines, { color, bg, scale: o.pcode === PCODE_AVATAR ? 1 : 0.8, onTop: hover });
    e.label.position.set(0, 0, z);
    e.label.userData.labelOwner = e;
    e.group.add(e.label);
    if (hover) {
      this.hoverLabels.add(e);
      this.placeHoverLabel(e);
    }
  }

  /**
   * Hover text sits straight above the prim whatever way it is turned (as in
   * the desktop viewers): above the top of its rotated box, in world up, not the
   * prim's own z. The label is the prim's child, so the offset is turned back
   * into the prim's frame.
   */
  placeHoverLabel(e) {
    const q = e.group.getWorldQuaternion(this._hq ??= new THREE.Quaternion());
    const m = (this._hm ??= new THREE.Matrix4()).makeRotationFromQuaternion(q).elements;
    const s = e.obj.scale || [0.5, 0.5, 0.5];
    // world-z half height of the box: |R[2][i]| · size[i] / 2 (column-major elements)
    const half = (Math.abs(m[2]) * s[0] + Math.abs(m[6]) * s[1] + Math.abs(m[10]) * s[2]) / 2;
    e.label.position.set(0, 0, half + 0.25).applyQuaternion(q.invert());
  }

  refreshNames() {
    for (const e of this.objects.values()) if (e.obj.pcode === PCODE_AVATAR) this.updateLabel(e);
  }

  /** Name tags and floating text again (RLV changed what may be shown). */
  refreshLabels() {
    for (const e of this.objects.values()) this.updateLabel(e);
  }

  /**
   * RLV @camtextures: every face shows one texture (uuid), or plain grey
   * (null); false puts the real textures back.
   */
  setTextureOverride(spec) {
    const key = spec === false ? "off" : spec || "grey";
    if (key === (this.textureOverrideKey || "off")) return;
    this.textureOverrideKey = key;
    this.textureOverride = spec === false ? null : spec ? this.assets.texture(spec, { priority: 0, onReady: () => this.reapplyMaterials() }) : { texture: this.assets.placeholder };
    this.reapplyMaterials();
  }

  reapplyMaterials() {
    for (const set of this.materialsByTexture.values()) for (const fn of set) fn();
  }

  /**
   * RLV vision spheres (@camdrawmin / max): beyond min the world fades to
   * the colour, beyond max it is covered (alphaMax). null removes them.
   */
  setVision(v) {
    const key = v ? JSON.stringify(v) : "";
    if (key === (this.visionKey || "")) return;
    this.visionKey = key;
    for (const m of this.vision || []) {
      m.removeFromParent();
      m.geometry.dispose();
      m.material.dispose();
    }
    this.vision = null;
    if (!v) return;
    const color = new THREE.Color(v.color[0], v.color[1], v.color[2]);
    const sphere = (r, a) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: a, side: THREE.BackSide, depthWrite: false, fog: false }));
      m.scale.setScalar(r);
      m.renderOrder = 900;
      m.frustumCulled = false;
      this.scene.add(m);
      return m;
    };
    this.vision = [sphere(v.min, v.alphaMin), sphere(Math.max(v.min + 0.01, v.max), v.alphaMax)];
  }

  /**
   * Where an object is, for the order of its downloads (assets.score): its
   * node in the scene and a radius from its scale. Our own avatar and what it
   * wears always come first.
   */
  anchorOf(e) {
    let root = e;
    for (let i = 0; i < 64 && root.obj.parentId; i++) {
      const parent = this.parentEntry(root);
      if (!parent) break;
      root = parent;
    }
    if (root === this.selfEntry) return SELF_ANCHOR;
    const s = e.obj.scale || [1, 1, 1];
    return { node: e.group, radius: Math.min(64, Math.hypot(s[0] || 0, s[1] || 0, s[2] || 0) / 2) };
  }

  distanceTo(e) {
    const p = e.obj.position;
    const me = this.agent.position;
    if (!p || !me) return 100;
    if (e.obj.parentId) {
      // Child prims and attachments: their position is relative to the parent,
      // so use the distance of the object (or avatar) they belong to. Our own
      // avatar's attachments come first. (These used to all share 10, so our
      // body waited behind every attachment and linked prim in sight.)
      let root = e;
      for (let i = 0; i < 64; i++) {
        const parent = this.parentEntry(root);
        if (!parent) break;
        root = parent;
      }
      if (root === this.selfEntry) return 0;
      if (root === e || root.obj.parentId) return 30; // parent not here yet
      return this.distanceTo(root);
    }
    const dx = p[0] - me[0] + (e.region.originX - (this.agent.region?.originX ?? e.region.originX));
    const dy = p[1] - me[1] + (e.region.originY - (this.agent.region?.originY ?? e.region.originY));
    return Math.hypot(dx, dy, p[2] - me[2]);
  }

  // -------------------------------------------------------------------------
  // Picking
  // -------------------------------------------------------------------------
  pick(clientX, clientY, opts = {}) {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    // HUDs are on top of everything: they get the click first
    const hud = opts.hud === false ? null : this.pickHud(ndc, ray);
    if (hud) return hud;
    ray.setFromCamera(ndc, this.camera);
    const targets = [];
    for (const n of this.regionNodes.values()) targets.push(n.group);
    const hits = ray.intersectObjects(targets, true);
    for (const h of hits) {
      if (h.object.isSprite) continue;
      let o = h.object;
      while (o && !o.userData.entry && !o.userData.terrain) o = o.parent;
      if (!o) continue;
      if (o.userData.terrain) return { terrain: true, point: h.point };
      const e = o.userData.entry;
      if (e.isSelf || this.rootOf(e).culled) continue;
      return this.surfaceHit(e, h, false);
    }
    return null;
  }

  pickHud(ndc, ray = new THREE.Raycaster()) {
    if (!this.showHud || !this.hudRoot?.children.some((g) => g.children.length)) return null;
    ray.setFromCamera(ndc, this.hudCamera);
    // setFromCamera starts an orthographic ray at the camera's plane (x = 0 here), but
    // HUD prims are drawn, and clickable, anywhere between the near and far planes:
    // HUDs such as Aeros sit at x < 0. Start the ray at the near plane instead.
    ray.ray.origin.addScaledVector(ray.ray.direction, this.hudCamera.near);
    for (const h of ray.intersectObjects(this.hudRoot.children, true)) {
      if (h.object.isSprite) continue;
      let o = h.object;
      while (o && !o.userData.entry) o = o.parent;
      if (o) return this.surfaceHit(o.userData.entry, h, true);
    }
    return null;
  }

  /** Is the pointer over a HUD (for the cursor)? Cheap: only the HUD is tested. */
  hudAt(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    return this.pickHud(ndc);
  }

  /**
   * What a touch reports (llDetectedTouchFace / UV / ST / Pos / Normal /
   * Binormal): the face, its texture coordinates (with the face's texture
   * transform, as drawn) and surface coordinates (without), the point in
   * region coordinates (HUD coordinates for a HUD) and the surface normal.
   */
  surfaceHit(e, h, isHud) {
    const gi = h.face?.materialIndex ?? 0;
    const face = h.object.userData.faceMap?.[gi] ?? 0;
    const uv = h.uv ? [h.uv.x, h.uv.y] : [0, 0];
    const fd = h.object.userData.faceData?.[gi];
    const st = fd ? surfaceST(uv, fd) : uv.slice();
    const normal = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : new THREE.Vector3(0, 0, 1);
    // binormal: along the face's texture "up", approximated from the normal
    const ref = Math.abs(normal.z) < 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    const binormal = ref.sub(normal.clone().multiplyScalar(ref.dot(normal))).normalize();
    const pos = isHud ? h.point.clone() : this.regionNode(e.region).group.worldToLocal(h.point.clone());
    return {
      entry: e,
      face,
      point: h.point,
      hud: isHud,
      surface: { uv, st, face, position: [pos.x, pos.y, pos.z], normal: [normal.x, normal.y, normal.z], binormal: [binormal.x, binormal.y, binormal.z] },
    };
  }

  rootOf(e) {
    let cur = e;
    for (let i = 0; i < 64; i++) {
      const p = this.parentEntry(cur);
      if (!p || p.obj.pcode === PCODE_AVATAR) return cur;
      cur = p;
    }
    return cur;
  }

  // -------------------------------------------------------------------------
  // Frame loop
  // -------------------------------------------------------------------------
  frame() {
    if (this.disposed) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    this.fpsTime += dt;
    this.frameCount++;
    if (this.fpsTime >= 1) {
      this.fps = Math.round(this.frameCount / this.fpsTime);
      this.fpsTime = 0;
      this.frameCount = 0;
    }
    // terrain rebuilds (throttled)
    for (const n of this.regionNodes.values()) {
      // (dirty also when a neighbour's land changed: the edges join it)
      if (n.terrainDirty && now - (n.lastTerrain || 0) > 400) {
        n.lastTerrain = now;
        n.terrainDirty = false;
        this.rebuildTerrain(n);
      }
    }
    // dead reckoning
    for (const e of this.objects.values()) {
      if (!e.vel && !e.omega) continue;
      const t = Math.min(1.5, (now - e.updatedAt) / 1000);
      if (e.vel) e.group.position.set(e.basePos[0] + e.vel[0] * t, e.basePos[1] + e.vel[1] * t, e.basePos[2] + e.vel[2] * t);
      if (e.omega && e.baseQuat) {
        const w = e.omega;
        const mag = Math.hypot(w[0], w[1], w[2]);
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(w[0] / mag, w[1] / mag, w[2] / mag), mag * ((now - e.updatedAt) / 1000));
        e.group.quaternion.copy(e.baseQuat).premultiply(q);
      }
    }
    for (const e of this.avatars) if (e.group.visible !== false) e.rig.update(dt);
    for (const e of this.animated) this.animateTextures(e, now);
    this.updateCamera(dt);
    // download order follows the camera: what is near and in view first
    if (this.labelTick % 10 === 0) this.assets.setView(this.camera);
    if (++this.labelTick % 15 === 0) this.cullLabels();
    for (const e of this.hoverLabels) {
      if (!e.label || !this.objects.has(e.key)) this.hoverLabels.delete(e);
      else if (e.label.visible) this.placeHoverLabel(e);
    }
    if (this.labelTick % 10 === 5) this.cullObjects();
    if (this.skyDome) this.skyDome.position.copy(this.camera.position);
    if (this.vision) {
      const at = this.selfPosition();
      for (const m of this.vision) m.position.copy(at);
    }
    const lim = this.agent.rlv?.camera();
    const base = this.baseFov || 60; // degrees; @setcam_fov changes it
    const fov = lim ? THREE.MathUtils.clamp(base, THREE.MathUtils.radToDeg(lim.fovMin || 0), Number.isFinite(lim.fovMax) ? THREE.MathUtils.radToDeg(lim.fovMax) : 179) : base;
    if (this.camera.fov !== fov) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    this.onFrame?.(dt);
    this.onFrameExtra?.(dt);
    this.gfx.update();
    this.updateParticles(dt);
    this.gfx.render();
    if (this.showHud && this.hudRoot.children.some((g) => g.children.length)) {
      // over the world, with its own depth
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.hudScene, this.hudCamera);
      this.renderer.autoClear = true;
    }
  }

  /** Hide objects whose nearest point is beyond the draw distance from the camera. */
  cullObjects() {
    if (!this.camera) return;
    const cam = this.camera.position;
    const dd = this.drawDistance;
    const v = new THREE.Vector3();
    for (const n of this.regionNodes.values()) {
      for (const g of n.group.children) {
        const e = g.userData.entry;
        if (!e) continue;
        g.getWorldPosition(v);
        const culled = e !== this.selfEntry && v.distanceTo(cam) - cullRadius(e) > dd;
        if (culled === !!e.culled) continue;
        e.culled = culled;
        g.visible = !culled && !(e.obj.parentId && !this.parentEntry(e));
      }
    }
  }

  updateParticles(dt) {
    const p = this.particles;
    if (!p.views.size) return;
    // particles that aren't emissive take the light of the sky
    const L = p.light;
    L.copy(this.hemi.color).multiplyScalar(this.hemi.intensity * 0.55);
    L.r = Math.min(1, L.r + this.sun.color.r * this.sun.intensity * 0.25);
    L.g = Math.min(1, L.g + this.sun.color.g * this.sun.intensity * 0.25);
    L.b = Math.min(1, L.b + this.sun.color.b * this.sun.intensity * 0.25);
    p.update(dt, this.camera, (key, sys) => {
      const e = this.objects.get(key);
      if (!e) return null;
      const pos = new THREE.Vector3(), rot = new THREE.Quaternion();
      e.group.getWorldPosition(pos);
      e.group.getWorldQuaternion(rot);
      let target = null;
      if (sys.targetId && sys.targetId !== NULL_KEY && sys.targetId !== e.obj.fullId) {
        const t = this.byFullId.get(sys.targetId);
        if (t?.group.parent) t.group.getWorldPosition((target = new THREE.Vector3()));
      }
      // HUD particles aren't drawn, nor those of objects out of draw distance
      return { pos, rot, target, emit: !this.isHud(e) && !this.rootOf(e).culled };
    });
  }

  selfPosition() {
    if (this.selfEntry) {
      const v = new THREE.Vector3();
      this.selfEntry.group.getWorldPosition(v);
      return v;
    }
    const p = this.agent.position || [128, 128, 30];
    return new THREE.Vector3(p[0], p[1], p[2]);
  }

  // ---- camera controls (called from input handlers) ---------------------------
  /** Point the follow camera looks at: the avatar's upper body. */
  avatarFocus() {
    return this.selfPosition().add(new THREE.Vector3(0, 0, 0.6));
  }

  /** Switch to orbit mode around the avatar without moving the camera (start of a plain drag). */
  beginOrbit() {
    const cam = this.cam;
    if (cam.mode === "orbit") return;
    cam.mode = "orbit";
    cam.focus = null;
    cam.yaw = this.agent.bodyYaw + Math.PI;
    cam.pitch = cam.followPitch;
    cam.distance = cam.followDist;
  }

  /** Alt-click: focus on a point, keeping the camera where it is. */
  focusOn(point) {
    const cam = this.cam;
    const from = this.camera.position;
    const off = from.clone().sub(point);
    const d = Math.max(0.3, off.length());
    cam.mode = "orbit";
    cam.focus = point.clone();
    cam.distance = d;
    cam.yaw = Math.atan2(off.y, off.x);
    cam.pitch = Math.asin(Math.max(-1, Math.min(1, off.z / d)));
  }

  /**
   * People list camera button and double-click: a close view of another avatar, from the side the
   * camera is on now. False when that avatar isn't drawn (beyond draw distance).
   * Moving or Esc brings the camera back, as after Alt-click.
   */
  focusOnAvatar(fullId) {
    const e = this.avatarEntry(fullId);
    if (!e) return false;
    const target = new THREE.Vector3();
    e.group.getWorldPosition(target);
    target.z += 0.6; // upper body, as for our own avatar
    this.closeUp(target);
    return true;
  }

  /** The same for a place ([x, y, z] in the agent's region): an avatar known only from the region's map. */
  focusOnPlace(p) {
    this.closeUp(new THREE.Vector3(...p));
  }

  closeUp(target) {
    const off = this.camera.position.clone().sub(target);
    const cam = this.cam;
    cam.mode = "orbit";
    cam.focus = target;
    cam.distance = 3;
    cam.yaw = Math.atan2(off.y, off.x);
    cam.pitch = 0.2;
  }

  orbitCamera(dYaw, dPitch) {
    this.beginOrbit();
    this.cam.yaw += dYaw;
    this.cam.pitch = Math.max(-1.45, Math.min(1.45, this.cam.pitch + dPitch));
  }

  zoomCamera(factor) {
    const cam = this.cam;
    if (cam.mode === "follow") cam.followDist = Math.max(0.8, Math.min(60, cam.followDist * factor));
    else cam.distance = Math.max(0.3, Math.min(250, cam.distance * factor));
  }

  /** Ctrl+Alt+Shift drag: move the focus point across the view. dx/dy in pixels. */
  panCamera(dx, dy) {
    const cam = this.cam;
    this.beginOrbit();
    if (!cam.focus) cam.focus = this.avatarFocus();
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    const k = (cam.distance * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 2) / (this.canvas.clientHeight || 600);
    cam.focus.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
  }

  /** Back behind the avatar (Esc, or moving the avatar). */
  resetCamera() {
    this.cam.mode = "follow";
    this.cam.focus = null;
  }

  /** Esc (Reset View): behind the avatar, level, at the default distance. */
  resetView() {
    this.resetCamera();
    this.cam.roll = 0;
    this.cam.followDist = 4.5;
  }

  /** Shift+Esc (Reset Camera Angles): level the camera, keep the distance. */
  resetCameraAngles() {
    this.cam.roll = 0;
    this.cam.pitch = this.cam.followPitch;
    this.resetCamera();
  }

  // ---- pictures for the MCP interface (mcp/tools.js look) ---------------------
  /**
   * Point the camera for a picture (orbit mode): at `at` ([x, y, z] in the
   * agent's region), from `from`, or from `distance` metres toward compass
   * `heading` (degrees the camera looks toward: 0 north, 90 east) and `pitch`
   * (degrees looking down). Without a heading the camera stands on the
   * avatar's side. Returns a function that puts the camera back.
   */
  pointCamera({ at, from, distance = 8, heading, pitch } = {}) {
    const cam = this.cam;
    const saved = { ...cam, focus: cam.focus?.clone() || null };
    const focus = new THREE.Vector3(at[0], at[1], at[2]);
    let yaw, p, d;
    if (Array.isArray(from)) {
      const off = new THREE.Vector3(from[0], from[1], from[2]).sub(focus);
      d = Math.max(0.3, off.length());
      yaw = Math.atan2(off.y, off.x);
      p = Math.asin(Math.max(-1, Math.min(1, off.z / d)));
    } else {
      d = Math.max(0.3, distance);
      if (Number.isFinite(heading)) {
        const h = THREE.MathUtils.degToRad(heading);
        yaw = Math.atan2(-Math.cos(h), -Math.sin(h)); // the camera stands opposite where it looks
      } else {
        const me = this.selfPosition();
        const off = me.clone().sub(focus);
        yaw = Math.hypot(off.x, off.y) > 0.5 ? Math.atan2(off.y, off.x) : this.agent.bodyYaw + Math.PI;
      }
      p = THREE.MathUtils.degToRad(Number.isFinite(pitch) ? pitch : 20);
    }
    Object.assign(cam, { mode: "orbit", focus, distance: d, yaw, pitch: Math.max(-1.5, Math.min(1.5, p)), roll: 0 });
    this.camPos = null; // no smoothing: straight there
    return () => {
      Object.assign(this.cam, saved);
      this.camPos = null;
    };
  }

  /**
   * Draw one frame at width × height pixels and return it as a Blob (a JPEG, or `type`). The
   * caller stops the animation loop first (multi/graphics.js capture) so no
   * frame is presented between drawing and reading the canvas.
   */
  async snapshot(width, height, quality = 0.85, type = "image/jpeg") {
    const r = this.renderer;
    const ratio = r.getPixelRatio();
    try {
      r.setPixelRatio(1);
      r.setSize(width, height, false);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
      this.layoutHud(width / height);
      this.frame();
      const blob = await new Promise((resolve) => this.canvas.toBlob(resolve, type, quality));
      if (!blob) throw new Error("the 3D view gave no picture");
      return blob;
    } finally {
      r.setPixelRatio(ratio);
      this.resize();
    }
  }

  /** The camera's position, for describing a picture. */
  cameraPosition() {
    const c = this.camera.position;
    return [c.x, c.y, c.z];
  }

  updateCamera(dt) {
    const cam = this.cam;
    const yaw = this.agent.bodyYaw;
    if (this.agent.mouselook) {
      const head = this.selfPosition().add(new THREE.Vector3(0, 0, 0.7));
      this.camera.position.copy(head);
      const dir = new THREE.Vector3(Math.cos(yaw) * Math.cos(cam.mlPitch), Math.sin(yaw) * Math.cos(cam.mlPitch), -Math.sin(cam.mlPitch));
      this.camera.lookAt(head.clone().add(dir));
      this.camPos = this.camLook = null;
    } else {
      // RLV: the camera may have to stay near the avatar (@camunlock, @camavdist)
      const lim = this.agent.rlv?.camera();
      if (lim && cam.focus && (lim.unlock || cam.focus.distanceTo(this.avatarFocus()) > lim.avDist)) cam.focus = null;
      const orbit = cam.mode === "orbit";
      const look = orbit && cam.focus ? cam.focus.clone() : this.avatarFocus();
      const a = orbit ? cam.yaw : yaw + Math.PI;
      const p = orbit ? cam.pitch : cam.followPitch;
      const d = orbit ? cam.distance : cam.followDist;
      const pos = new THREE.Vector3(look.x + Math.cos(a) * Math.cos(p) * d, look.y + Math.sin(a) * Math.cos(p) * d, look.z + Math.sin(p) * d);
      // RLV @camdistmax / @camdistmin: how far the camera may be from the avatar
      if (lim && (Number.isFinite(lim.maxDist) || lim.minDist > 0)) {
        const head = this.avatarFocus();
        const off = pos.clone().sub(head);
        const len = off.length() || 0.001;
        const want = Math.max(lim.minDist, Math.min(lim.maxDist, len));
        if (want !== len) pos.copy(head).addScaledVector(off, want / len);
      }
      // keep the camera above ground
      const n = this.agent.region && this.regionNodes.get(String(this.agent.region.handle));
      if (n) {
        const gh = n.region.heightmap.sample(pos.x, pos.y) + 0.3;
        if (pos.z < gh) pos.z = gh;
      }
      // short smoothing only; nothing drifts once the target stops changing
      if (!this.camPos || this.camPos.distanceTo(pos) > 50) {
        this.camPos = pos.clone();
        this.camLook = look.clone();
      } else {
        const t = Math.min(1, dt * 12);
        this.camPos.lerp(pos, t);
        this.camLook.lerp(look, t);
      }
      this.camera.position.copy(this.camPos);
      this.camera.lookAt(this.camLook);
      if (cam.roll) this.camera.rotateZ(cam.roll);
    }
    // feed the camera back to the agent (used in AgentUpdate for interest lists)
    const at = new THREE.Vector3();
    this.camera.getWorldDirection(at);
    const left = new THREE.Vector3(0, 0, 1).cross(at).normalize();
    const up = at.clone().cross(left).normalize();
    const c = this.camera.position;
    this.agent.camera = { center: [c.x, c.y, c.z], at: [at.x, at.y, at.z], left: [left.x, left.y, left.z], up: [up.x, up.y, up.z] };
  }
}

const solidCache = new Map();
function solidTexture(hex) {
  let t = solidCache.get(hex);
  if (!t) {
    const c = new THREE.Color(hex);
    t = new THREE.DataTexture(new Uint8Array([c.r * 255, c.g * 255, c.b * 255, 255]), 1, 1, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.needsUpdate = true;
    solidCache.set(hex, t);
  }
  return t;
}
