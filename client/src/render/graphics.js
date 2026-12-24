// Firestorm's graphics options for the scene: transparent water, ambient
// occlusion, screen space reflections, mirrors, sun / moon and projector
// shadows and local (point and projector) lights.
//
// Ambient occlusion and reflections are post passes over one scene pass that
// also writes normals (and metalness / roughness for reflections); with both
// off the scene is drawn straight to the screen. Local lights come from a
// fixed pool given to the nearest lit objects every few frames, so a light
// coming into range doesn't recompile every material.
import * as THREE from "three/webgpu";
import {
  pass, mrt, output, normalView, metalness, roughness, vec2, vec3, vec4, float, color, sample, screenUV, mix, abs, step, cos, dot, normalize,
  packNormalToRGB, unpackRGBToNormal, blendColor, positionWorld, transformNormalToView, viewportSharedTexture, viewportLinearDepth, linearDepth,
  cameraNear, cameraFar, cameraPosition, reflector, reference, uniform,
} from "three/tsl";
import { ssr } from "three/addons/tsl/display/SSRNode.js";
import { ao } from "three/addons/tsl/display/GTAONode.js";

import { SHADOWS, GFX_DEFAULTS } from "./gfx-options.js";
export { SHADOWS, GFX_DEFAULTS };

const _size = new THREE.Vector2();
const MAX_PROJECTORS = 4;
const MAX_SHADOWED_PROJECTORS = 2;
const LIGHT_RANGE = 64; // metres from the camera
const MIRROR_RANGE = 24;
const SHADOW_BOX = 40; // half size of the sun's shadow box, metres

/** SL's light intensity is the colour's alpha; radius and falloff shape it. */
export function lightParams(light) {
  const [r, g, b, a] = light.color;
  return {
    color: new THREE.Color(r, g, b).convertSRGBToLinear(),
    intensity: Math.max(0, a) * 3,
    distance: Math.max(0.1, light.radius || 10),
    decay: Math.max(0, Math.min(2, light.falloff ?? 0.75)),
  };
}

const TAU = Math.PI * 2;

/**
 * A small sum of travelling waves: the water surface's normal at a world point.
 * Each wave's phase is counted in cycles and kept within one: the part from
 * time and from where the region lies on the grid (`origin()`: its global
 * corner, so the waves run on across region borders and don't jump when the
 * avatar crosses one) is worked out here in double precision, wrapped, and
 * passed in. A GPU's cos() of the raw phase, which grows with time and
 * distance, loses precision, and the waves stepped and jumped.
 */
function waveNormal(origin = () => null) {
  const p = positionWorld.xy;
  const waves = [
    [0.96, 0.28, 0.55, 0.05, 0.9],
    [-0.42, 0.91, 0.9, 0.035, 1.2],
    [0.7, -0.71, 1.7, 0.02, 1.6],
    [-0.88, -0.47, 3.1, 0.01, 2.3],
  ];
  let dx = float(0), dy = float(0);
  for (const [x, y, k, a, s] of waves) {
    const f = k / TAU; // cycles per metre
    const phase = uniform(0).onRenderUpdate((frame) => {
      const o = origin();
      const there = o ? (o[0] * x + o[1] * y) * f : 0;
      const t = (frame.time * s) / TAU;
      return (there % 1) + (t % 1);
    });
    const c = cos(dot(p, vec2(x * f, y * f)).add(phase).fract().mul(TAU)).mul(a * k);
    dx = dx.add(c.mul(x));
    dy = dy.add(c.mul(y));
  }
  // calmer with distance, where single pixels would only sparkle
  const calm = positionWorld.distance(cameraPosition).div(120).saturate().oneMinus();
  return normalize(vec3(dx.negate().mul(calm), dy.negate().mul(calm), 1));
}

export class Graphics {
  constructor(world) {
    this.w = world;
    this.opts = { ...GFX_DEFAULTS };
    this.lit = new Set(); // entries with a light
    this.probes = new Set(); // entries that are reflection probes
    this.points = [];
    this.spots = [];
    this.pipeline = null;
    this.canvasSize = new THREE.Vector2(); // the drawing size the post passes last drew to the canvas at
    this.tick = 0;
    this.waterMats = new Set();
  }

  init() {
    const { renderer, scene } = this.w;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const sun = this.w.sun;
    sun.shadow.mapSize.set(2048, 2048);
    const c = sun.shadow.camera;
    c.left = -SHADOW_BOX;
    c.right = SHADOW_BOX;
    c.top = SHADOW_BOX;
    c.bottom = -SHADOW_BOX;
    c.near = 1;
    c.far = 700;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.04;
    // the mirror: a reflection of the scene laid over surfaces on the probe's plane
    this.mirror = null;
    this.whiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    this.whiteTex.needsUpdate = true;
    // what water reflects: the sky's horizon colour (kept up to date by setSkyColor)
    this.waterEnv = new THREE.DataTexture(new Uint8Array([176, 196, 220, 255]), 1, 1, THREE.RGBAFormat);
    this.waterEnv.mapping = THREE.EquirectangularReflectionMapping;
    this.waterEnv.colorSpace = THREE.SRGBColorSpace;
    this.waterEnv.needsUpdate = true;
    void scene;
  }

  setSkyColor(c) {
    if (!this.waterEnv) return;
    const s = c.clone().convertLinearToSRGB();
    this.waterEnv.image.data.set([s.r * 255, s.g * 255, s.b * 255, 255].map((v) => Math.max(0, Math.min(255, Math.round(v)))));
    this.waterEnv.needsUpdate = true;
  }

  apply(opts) {
    const prev = this.opts;
    this.opts = { ...GFX_DEFAULTS, ...opts };
    const o = this.opts;
    this.w.sun.castShadow = o.shadows >= SHADOWS.SUN;
    if (o.localLights !== prev.localLights || !this.poolReady) this.buildLightPool();
    if (o.transparentWater !== prev.transparentWater || !this.waterReady) this.refreshWater();
    if (!o.mirrors) this.setMirror(null);
    this.buildPipeline();
  }

  // ---- post passes ------------------------------------------------------------
  buildPipeline() {
    const { renderer, scene, camera } = this.w;
    this.pipeline?.dispose();
    this.pipeline = null;
    const o = this.opts;
    if (!o.ambientOcclusion && !o.ssr) return;
    const scenePass = pass(scene, camera);
    // normals (and metalness / roughness) blend by the fragment's own alpha, so
    // the see-through parts of particles and alpha faces leave what's behind
    const outputs = { output, normal: vec4(packNormalToRGB(normalView), output.a) };
    if (o.ssr) outputs.metalrough = vec4(metalness, roughness, 0, output.a);
    const targets = mrt(outputs);
    for (const k of Object.keys(outputs)) if (k !== "output") targets.setBlendMode(k, new THREE.BlendMode(THREE.NormalBlending));
    scenePass.setMRT(targets);
    scenePass.getTexture("normal").type = THREE.UnsignedByteType;
    if (o.ssr) scenePass.getTexture("metalrough").type = THREE.UnsignedByteType;
    const colorTex = scenePass.getTextureNode("output");
    const depthTex = scenePass.getTextureNode("depth");
    const normalTex = scenePass.getTextureNode("normal");
    const normal = sample((uv) => unpackRGBToNormal(normalTex.sample(uv).rgb));
    let out = colorTex;
    if (o.ambientOcclusion) {
      const aoPass = ao(depthTex, normal, camera);
      aoPass.resolutionScale = 0.5;
      aoPass.radius.value = 0.6; // metres
      aoPass.distanceExponent.value = 1.5;
      const occ = aoPass.getTextureNode().sample(screenUV).r;
      out = vec4(colorTex.rgb.mul(occ), colorTex.a);
    }
    if (o.ssr) {
      const mr = scenePass.getTextureNode("metalrough");
      const reflections = ssr(colorTex, depthTex, normal, { metalnessNode: mr.r, roughnessNode: mr.g, camera });
      reflections.resolutionScale = 0.5;
      reflections.maxDistance.value = 24;
      reflections.thickness.value = 0.05;
      out = blendColor(out, reflections);
    }
    const pipeline = new THREE.RenderPipeline(renderer);
    pipeline.outputNode = out;
    this.pipeline = pipeline;
    this.canvasSize.set(0, 0); // its first frame draws the scene straight to the canvas first (render)
  }

  render() {
    const r = this.w.renderer;
    if (!this.pipeline) return r.render(this.w.scene, this.w.camera);
    // With the post passes (ambient occlusion, reflections) only their last
    // pass draws to the canvas. In WebView2 (the desktop app on Windows) that
    // draws nothing, and the view stays transparent, until the canvas has had
    // one ordinary frame at its size: after 3D is turned on, the pane or window
    // is resized, or a picture is drawn at its own size. So draw the scene
    // straight to the canvas once then; the passes draw over it in this frame.
    const s = r.getDrawingBufferSize(_size);
    if (!s.equals(this.canvasSize)) {
      this.canvasSize.copy(s);
      r.render(this.w.scene, this.w.camera);
    }
    this.pipeline.render();
  }

  // ---- water -----------------------------------------------------------------
  waterMaterial() {
    if (!this.water || this.water.transparentWater !== this.opts.transparentWater) this.water = this.makeWater();
    return this.water.mat;
  }

  makeWater() {
    const o = this.opts;
    const deep = color(0x0b3550);
    const n = waveNormal(() => {
      const r = this.w.agent?.region;
      return r ? [r.originX, r.originY] : null;
    });
    // some metalness: screen space reflections take their strength from it (and the
    // mirror's reflection pass has no room for a per-material override)
    const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.1, metalness: 0.35 });
    mat.normalNode = transformNormalToView(n);
    mat.envMap = this.waterEnv;
    if (o.transparentWater) {
      // what is under the surface, bent by the waves and lost in murk with depth
      const below = viewportSharedTexture(screenUV.add(n.xy.mul(0.035)));
      const depth = viewportLinearDepth.sub(linearDepth()).mul(cameraFar.sub(cameraNear)).max(0);
      const murk = depth.div(6).saturate();
      mat.colorNode = vec4(deep, 1);
      mat.backdropNode = mix(below.rgb.mul(vec3(0.72, 0.88, 0.92)), deep, murk.mul(0.9));
      mat.backdropAlphaNode = float(1);
      mat.transparent = true;
      mat.depthWrite = true;
    } else {
      mat.colorNode = vec4(deep, 1);
    }
    return { mat, transparentWater: o.transparentWater };
  }

  refreshWater() {
    this.waterReady = true;
    const old = this.water?.mat;
    const mat = this.waterMaterial();
    for (const n of this.w.regionNodes.values()) if (n.water) n.water.material = mat;
    if (old && old !== mat) old.dispose();
  }

  // ---- local lights -------------------------------------------------------------
  buildLightPool() {
    this.poolReady = true;
    const scene = this.w.scene;
    for (const l of [...this.points, ...this.spots]) {
      l.removeFromParent();
      l.target?.removeFromParent();
      l.dispose?.();
    }
    this.points = [];
    this.spots = [];
    const n = this.opts.localLights;
    if (!n) return;
    for (let i = 0; i < n; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 10, 1);
      l.castShadow = false;
      scene.add(l);
      this.points.push(l);
    }
    for (let i = 0; i < MAX_PROJECTORS; i++) {
      const l = new THREE.SpotLight(0xffffff, 0, 10, Math.PI / 4, 0.2, 1);
      l.map = this.whiteTex; // always a map, so switching textures doesn't recompile
      l.shadow.mapSize.set(1024, 1024);
      l.shadow.bias = -0.0008;
      scene.add(l);
      scene.add(l.target);
      this.spots.push(l);
    }
  }

  /** Keep track of lit objects and reflection probes (call when an object changes). */
  track(e) {
    const x = e.obj.extra || {};
    if (x.light && x.light.color[3] > 0 && !this.w.isHud(e)) this.lit.add(e);
    else this.lit.delete(e);
    if (x.reflectionProbe) this.probes.add(e);
    else if (this.probes.delete(e) && e.mesh) e.mesh.visible = true;
  }

  untrack(e) {
    this.lit.delete(e);
    this.probes.delete(e);
    if (this.mirror?.entry === e) this.setMirror(null);
  }

  assignLights() {
    const cam = this.w.camera.position;
    const v = new THREE.Vector3();
    const near = [];
    for (const e of this.lit) {
      if (!e.group.parent || this.w.rootOf(e).culled) continue;
      e.group.getWorldPosition(v);
      const d = v.distanceTo(cam);
      if (d - (e.obj.extra.light.radius || 0) > LIGHT_RANGE) continue;
      near.push({ e, d });
    }
    near.sort((a, b) => a.d - b.d);
    const projectors = [], points = [];
    for (const n of near) {
      const x = n.e.obj.extra;
      if (x.lightImage && this.spots.length && projectors.length < this.spots.length) projectors.push(n.e);
      else if (points.length < this.points.length) points.push(n.e);
    }
    this.pointAssign = points;
    this.spotAssign = projectors;
    const shadowsOn = this.opts.shadows >= SHADOWS.PROJECTORS;
    this.spots.forEach((l, i) => {
      const cast = shadowsOn && i < MAX_SHADOWED_PROJECTORS && !!projectors[i];
      if (l.castShadow !== cast) l.castShadow = cast;
    });
  }

  placeLights() {
    const v = new THREE.Vector3(), q = new THREE.Quaternion();
    this.points.forEach((l, i) => {
      const e = this.pointAssign?.[i];
      if (!e || !e.group.parent) {
        l.intensity = 0;
        return;
      }
      const p = lightParams(e.obj.extra.light);
      e.group.getWorldPosition(l.position);
      l.color.copy(p.color);
      l.intensity = p.intensity;
      l.distance = p.distance;
      l.decay = p.decay;
    });
    this.spots.forEach((l, i) => {
      const e = this.spotAssign?.[i];
      if (!e || !e.group.parent) {
        l.intensity = 0;
        return;
      }
      const x = e.obj.extra;
      const p = lightParams(x.light);
      e.group.getWorldPosition(l.position);
      e.group.getWorldQuaternion(q);
      // a projector shines down its object's -Z
      v.set(0, 0, -1).applyQuaternion(q);
      l.target.position.copy(l.position).add(v);
      l.color.copy(p.color);
      l.intensity = p.intensity * 1.5;
      l.distance = p.distance;
      l.decay = p.decay;
      l.angle = Math.min(Math.PI / 2 - 0.01, Math.max(0.02, (x.lightImage.fov || 1) / 2));
      l.penumbra = Math.min(1, Math.max(0, 0.1 + Math.abs(x.lightImage.focus || 0) * 0.04));
      const id = x.lightImage.textureId;
      if (l.userData.textureId !== id) {
        l.userData.textureId = id;
        l.map = this.whiteTex;
        if (id && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(id)) {
          const t = this.w.assets.texture(id, { priority: 6 });
          if (t.state === "ready") l.map = t.texture;
          else this.w.assets.texture(id, { onReady: (te) => l.userData.textureId === id && (l.map = te.texture) });
        }
      }
    });
  }

  // ---- mirrors -------------------------------------------------------------------
  /** The nearest mirror probe in range (Second Life draws one mirror at a time). */
  pickMirror() {
    if (!this.opts.mirrors) return null;
    const cam = this.w.camera.position;
    const v = new THREE.Vector3();
    let best = null, bestD = MIRROR_RANGE;
    for (const e of this.probes) {
      if (!e.obj.extra.reflectionProbe.mirror || !e.group.parent || this.w.rootOf(e).culled) continue;
      e.group.getWorldPosition(v);
      const d = v.distanceTo(cam);
      if (d < bestD) {
        best = e;
        bestD = d;
      }
    }
    return best;
  }

  setMirror(e) {
    if (!e) {
      if (this.mirror) this.mirror.mesh.visible = false;
      if (this.mirror) this.mirror.entry = null;
      return;
    }
    if (!this.mirror) {
      const refl = reflector({ resolutionScale: 0.5, generateMipmaps: false, bounces: false });
      // no depth test (it would fight the surface it lies on): instead, only where
      // the scene's depth puts something on the mirror's plane (within 10 cm)
      const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, fog: false });
      const gap = abs(viewportLinearDepth.sub(linearDepth()).mul(cameraFar.sub(cameraNear)));
      mat.colorNode = refl.rgb;
      mat.opacityNode = step(gap, float(0.1)).mul(0.92);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      mesh.renderOrder = 4;
      mesh.userData.noShadow = true;
      // the reflection is clipped 2 cm in front of the surface, or the surface itself (on the plane) fills it
      refl.target.position.z = 0.02;
      mesh.add(refl.target);
      this.w.scene.add(mesh);
      this.mirror = { refl, mesh, entry: null };
    }
    const m = this.mirror;
    m.entry = e;
    m.mesh.visible = true;
  }

  placeMirror() {
    const m = this.mirror;
    if (!m?.entry) return;
    const e = m.entry;
    // the plane through the probe's centre, facing its +Z (LLHeroProbeManager)
    e.group.getWorldPosition(m.mesh.position);
    e.group.getWorldQuaternion(m.mesh.quaternion);
    const s = e.obj.scale || [1, 1, 1];
    m.mesh.scale.set(Math.max(0.1, s[0]), Math.max(0.1, s[1]), 1);
  }

  // ---- per frame --------------------------------------------------------------
  update() {
    const w = this.w;
    this.tick++;
    // the sun's shadow box follows the camera, a little ahead of it
    if (w.sun.castShadow) {
      const dir = w.lightDir || new THREE.Vector3(0.4, 0.3, 0.8).normalize();
      const fwd = new THREE.Vector3();
      w.camera.getWorldDirection(fwd);
      fwd.z = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize().multiplyScalar(SHADOW_BOX * 0.5);
      const focus = w.camera.position.clone().add(fwd);
      w.sun.target.position.copy(focus);
      w.sun.position.copy(focus).addScaledVector(dir, 300);
    }
    if (this.tick % 30 === 1) {
      // everything in the world casts and receives shadows, except what opts out
      w.world.traverse((o) => {
        if ((o.isMesh || o.isSkinnedMesh) && !o.userData.noShadow && !o.castShadow) {
          o.castShadow = true;
          o.receiveShadow = true;
        }
      });
    }
    if (this.tick % 6 === 1) {
      this.assignLights();
      for (const e of this.probes) if (e.mesh) e.mesh.visible = false; // probes are volumes, not drawn
      const mirror = this.pickMirror();
      if (mirror !== (this.mirror?.entry || null)) this.setMirror(mirror);
    }
    this.placeLights();
    this.placeMirror();
  }
}

/**
 * A see-through face shouldn't throw a solid shadow: while `on`, it casts
 * only where the texture and face together are at least half opaque.
 */
export function setShadowMask(mat, on) {
  if (!!mat.maskShadowNode === on || !mat.map) return;
  mat.maskShadowNode = on ? reference("map", "texture", mat).a.mul(reference("opacity", "float", mat)).greaterThan(0.5) : null;
}
