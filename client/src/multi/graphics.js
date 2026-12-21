// The 3D view. There is at most one: it belongs to one session at a time and
// moves when graphics are turned on for another. Sessions without it run
// headless (no renderer, no texture or mesh downloads, less bandwidth).
//
// The renderer (three.js, sound, RLV's camera rules) is loaded the first time
// graphics are turned on, so accounts that never show 3D don't hold its code.
import { EnvironmentController } from "../world/environment.js";

let renderModules = null;
function loadRenderer() {
  renderModules ||= Promise.all([import("../render/world.js"), import("../ui/media-ui.js"), import("../ui/rlv-ui.js")])
    .then(([world, media, rlv]) => ({ WorldRenderer: world.WorldRenderer, setupAudio: media.setupAudio, setupRlv: rlv.setupRlv }))
    .catch((e) => {
      renderModules = null; // e.g. offline for a moment: try again next time
      throw e;
    });
  return renderModules;
}

export class GraphicsView {
  /**
   * @param host      element the canvas goes in
   * @param settings  the app's settings (backend, draw distance, texture size, …)
   */
  constructor(host, settings) {
    this.host = host;
    this.settings = settings;
    this.session = null;
    this.world = null;
    this.canvas = null;
    this.offs = [];
    this.environment = null;
    this.envRegion = null;
    this.timers = [];
    this.paused = false;
    this.onFrame = null; // (dt) => void, while drawing
    this.onChange = null; // () => void: attached / detached
    this.audio = null; // sounds and parcel media of the account with the view
    this.rlvView = null; // RLV's camera / vision rules on the view
    // set by main.js: { saveSettings(), setMouselook(on, opts), onAudio(audio | null), onEnvironment(),
    // beforeTeardown(): the view is about to go, its canvas still there }
    this.hooks = {};
  }

  get active() {
    return !!this.world;
  }

  /** Turn graphics on for this session (and off for the one that had them). */
  async attach(session) {
    if (this.session === session) return;
    this.detach();
    this.session = session;
    session.rendered = true;
    // the renderer is built for the session's current agent; a new login brings a new one
    this.offs.push(session.on("agent", () => this.rebuild().catch((e) => console.error("[graphics]", e))));
    this.offs.push(session.on("disconnected", () => this.teardown()));
    this.onChange?.();
    if (session.agent && session.agent.status === "online") await this.build();
  }

  /** Graphics off: the session goes back to running headless. */
  detach() {
    const s = this.session;
    this.teardown();
    for (const off of this.offs.splice(0)) off();
    if (s) {
      s.rendered = false;
      s.cameraLive = false;
      if (s.agent?.status === "online") {
        s.agent.setLowBandwidth(true);
        s.agent.drawDistance = this.settings.botDrawDistance;
        s.headlessCamera();
      }
    }
    this.session = null;
    this.onChange?.();
  }

  async rebuild() {
    this.teardown();
    if (this.session?.agent) await this.build();
  }

  async build() {
    const session = this.session;
    const { WorldRenderer, setupAudio, setupRlv } = await loadRenderer();
    // detached, or another login, while the renderer was loading
    if (this.session !== session || this.world || !session.agent) return;
    const agent = session.agent;
    const canvas = document.createElement("canvas");
    canvas.className = "view";
    canvas.tabIndex = 0;
    this.host.replaceChildren(canvas);
    this.canvas = canvas;
    const world = new WorldRenderer(canvas, agent, this.settings);
    this.world = world;
    try {
      await world.init();
    } catch (e) {
      console.error(e);
      this.teardown();
      throw new Error(`Could not start ${this.settings.backend === "webgl2" ? "WebGL2" : "WebGPU/WebGL2"}: ${e.message}`);
    }
    if (this.world !== world) return world.dispose(); // detached while starting
    agent.setLowBandwidth(false);
    agent.drawDistance = this.settings.drawDistance;
    world.setDrawDistance(this.settings.drawDistance);
    this.wire(agent, world);
    world.hydrate();
    // sound is heard where the 3D view's camera is, so it comes and goes with the view
    try {
      this.audio = setupAudio({ agent, world, settings: this.settings, saveSettings: () => this.hooks.saveSettings?.() });
      // the account has been online a while: its parcel and the objects' looping sounds are known already
      if (agent.parcel) this.audio.media.setParcel(agent.parcel);
      for (const r of agent.regions.values()) {
        for (const o of r.objects.values()) if (o.sound?.soundId && o.fullId) this.audio.sounds.setAttached(r, o.fullId, o.sound, { isNew: true });
      }
    } catch (e) {
      console.warn("[audio]", e);
    }
    this.hooks.onAudio?.(this.audio);
    this.rlvView = setupRlv({
      agent,
      world,
      setMouselook: (on) => this.hooks.setMouselook?.(on, { force: true }),
      environment: () => this.environment,
      setEnvironmentChoice: (c) => {
        this.environment?.setChoice(c);
        this.hooks.onEnvironment?.();
      },
    });
    world.onFrame = (dt) => {
      this.audio?.update();
      this.onFrame?.(dt);
    };
    if (this.paused) world.renderer.setAnimationLoop(null);
    this.syncCamera();
    this.onChange?.();
  }

  /** While drawing, the renderer moves the agent's camera; otherwise the session keeps it on the avatar. */
  syncCamera() {
    const s = this.session;
    if (!s) return;
    s.cameraLive = !!this.world && !this.paused;
    if (!s.cameraLive) s.headlessCamera();
  }

  teardown() {
    if (this.world) this.hooks.beforeTeardown?.();
    for (const t of this.timers.splice(0)) clearInterval(t);
    this.rlvView?.dispose();
    this.rlvView = null;
    if (this.audio) {
      try {
        this.audio.dispose();
      } catch {}
      this.audio = null;
      this.hooks.onAudio?.(null);
    }
    if (this.session?.agent?.mouselook) {
      this.session.agent.mouselook = false;
      document.exitPointerLock?.();
    }
    this.agentOffs?.forEach((off) => off());
    this.agentOffs = null;
    this.world?.dispose();
    this.world = null;
    this.environment = null;
    this.envRegion = null;
    this.canvas?.remove();
    this.canvas = null;
    this.syncCamera();
  }

  /** Stop drawing while the session isn't on screen; the scene stays up to date. */
  setPaused(paused) {
    this.paused = paused;
    this.syncCamera();
    const r = this.world?.renderer;
    if (!r) return;
    if (paused) r.setAnimationLoop(null);
    else {
      this.world.lastFrame = performance.now();
      r.setAnimationLoop(() => this.world?.frame());
    }
  }

  /**
   * A picture for the MCP interface (mcp/tools.js look): point the camera
   * (`camera`, see WorldRenderer.pointCamera; null keeps the current view),
   * let `settle` ms pass so what comes into view loads, then draw one frame at
   * width × height. The camera goes back afterwards. `waitRendered` (ms, the
   * longest to wait) waits after that until the scene is fully rendered.
   * Resolves to { base64, camera: [x, y, z], note, rendered, loading, waited }.
   */
  async capture({ camera = null, width = 1024, height = 768, settle = 0, waitRendered = 0 } = {}) {
    const w = this.world;
    if (!w) throw new Error("3D graphics are not drawing for this account");
    const restore = camera ? w.pointCamera(camera) : null;
    // while the account is not on screen its view doesn't draw: draw now and then so the camera
    // moves, the download order follows it and textures reach the GPU
    const tick = this.paused ? setInterval(() => this.world === w && w.frame(), 250) : null;
    try {
      const began = performance.now();
      if (camera) w.markBusy(); // what the camera now sees starts loading with the next frame
      if (settle > 0) await new Promise((r) => setTimeout(r, settle));
      while (waitRendered > 0 && this.world === w && !w.renderState().rendered && performance.now() - began < settle + waitRendered) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (this.world !== w) throw new Error("3D graphics were turned off while the picture was taken");
      const state = w.renderState();
      const waited = performance.now() - began;
      w.renderer.setAnimationLoop(null);
      const blob = await w.snapshot(width, height);
      const pos = w.cameraPosition();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const pending = w.assets?.pendingCount?.() || 0;
      return {
        base64: btoa(bin), camera: pos, rendered: state.rendered, loading: state.loading, waited,
        note: pending ? `${pending} textures or meshes were still loading: look again with waitRendered: true (or a larger settle) for a sharper picture.` : "",
      };
    } finally {
      clearInterval(tick);
      restore?.();
      if (this.world === w && !this.paused) {
        w.lastFrame = performance.now();
        w.renderer.setAnimationLoop(() => w.frame());
      }
    }
  }

  /** Whether the scene is fully rendered: { rendered, loading } (WorldRenderer.renderState), or null without the view. */
  renderState() {
    return this.world ? this.world.renderState() : null;
  }

  /**
   * A picture of the view as it is now, at the size it is drawn, for the
   * gallery (gallery/capture.js). Resolves to a Blob of `type`.
   */
  async photo({ type = "image/jpeg", quality = 0.92 } = {}) {
    const w = this.world;
    if (!w || !this.canvas) throw new Error("3D graphics are not drawing for this account");
    w.renderer.setAnimationLoop(null);
    try {
      return await w.snapshot(this.canvas.width, this.canvas.height, quality, type);
    } finally {
      if (this.world === w && !this.paused) {
        w.lastFrame = performance.now();
        w.renderer.setAnimationLoop(() => w.frame());
      }
    }
  }

  wire(a, world) {
    const offs = [];
    const on = (ev, fn) => offs.push(a.on(ev, fn));
    this.agentOffs = offs;
    this.environment = new EnvironmentController({
      getEnvironment: (caps) => a.caps.get(caps.ExtEnvironment),
      fetchSettings: (caps, id) => {
        if (!caps.ViewerAsset) throw new Error("no ViewerAsset capability");
        return a.caps.fetchAsset(caps.ViewerAsset, "settings_id", id);
      },
      apply: (sky) => world.setEnvironment(sky),
      applySun: (dir) => world.setSun(dir),
      log: (m) => console.warn(m),
    });
    this.environment.setChoice(this.settings.environment || "shared");
    const loadEnv = (r) => {
      const env = this.environment;
      if (!env || !r?.caps || !Object.keys(r.caps).length || r === this.envRegion) return;
      this.envRegion = r;
      env.loadRegion(r.caps).then((ok) => !ok && this.envRegion === r && (this.envRegion = null)).catch(() => this.envRegion === r && (this.envRegion = null));
    };
    loadEnv(a.region);
    this.timers.push(setInterval(() => this.environment?.update(), 5000));
    on("region-added", (r) => world.regionNode(r));
    on("region-changed", (r) => {
      world.onRegionChanged();
      loadEnv(r || a.region);
    });
    on("region-removed", (r) => world.removeRegion(r));
    on("region-info", (r) => world.updateRegionInfo(r));
    on("caps", (r) => {
      if (r !== a.region) return;
      world.assets.setCaps(a.caps, r.caps);
      loadEnv(r);
    });
    on("terrain", (r) => world.terrainChanged(r));
    on("object-added", (r, o) => world.objectAdded(r, o));
    on("object-updated", (r, o) => world.objectUpdated(r, o));
    on("object-moved", (r, o, te) => world.objectMoved(r, o, te));
    on("object-removed", (r, o) => world.objectRemoved(r, o));
    on("avatar-appearance", (id) => world.applyAppearance(id));
    on("hover-height", () => world.applyHover());
    on("avatar-animation", (id) => world.applyAnimations(id));
    on("names", () => world.refreshNames());
    on("sun", (dir) => {
      if (!this.environment?.active && (this.environment?.choice ?? "shared") === "shared") world.setSun(dir);
    });
    on("teleport", (t) => {
      if (t.state !== "done") return;
      if (!t.local) world.clearAll();
      for (const r of a.regions.values()) {
        world.regionNode(r);
        if (r.handshakeDone) world.updateRegionInfo(r);
      }
      world.onRegionChanged();
    });
    if (a.ao) offs.push(a.ao.onChange?.(() => world.applyAnimations(a.agentId)) || (() => {}));
  }

  // settings changed in the panel
  applySettings() {
    const w = this.world;
    if (!w) return;
    w.setDrawDistance(this.settings.drawDistance);
    if (this.session?.agent) this.session.agent.drawDistance = this.settings.drawDistance;
    w.assets.maxTextureSize = this.settings.maxTextureSize;
    w.assets.setDetail({ lowRes: this.settings.assetDetail === "low", textures: this.settings.loadTextures !== false });
    w.setGraphics(this.settings.graphics);
    w.setMaxParticles(this.settings.maxParticles);
    w.refreshLabels();
    this.environment?.setChoice(this.settings.environment || "shared");
  }
}
