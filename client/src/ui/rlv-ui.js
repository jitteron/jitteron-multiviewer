// RLV on screen, for the account that has the 3D view: vision and texture
// restrictions, name tags, @setenv and @setcam. What works without graphics
// (chat and IM filters, teleport rules, outfit locks, auto-accepted lures,
// blocked messages) is in the agent and in multi/session.js, so it applies to
// every account; the interface closes what RLV hides (see main.js).
import * as THREE from "three/webgpu";
import { FIXED_TIMES } from "../world/environment.js";

export function setupRlv({ agent, world, setMouselook, environment, setEnvironmentChoice }) {
  const rlv = agent.rlv;
  if (!rlv) return null;

  // the @setenv_daytime choice before RLV took over, to go back to
  let envBefore = null;
  rlv.hooks.getEnv = (name) => {
    if (name.toLowerCase() !== "daytime") return "";
    const c = environment()?.choice;
    return c && FIXED_TIMES[c] !== undefined ? FIXED_TIMES[c] : -1;
  };

  const offs = [
    agent.on("rlv-changed", () => apply()),
    agent.on("rlv-setenv", (name, value) => {
      if (name.toLowerCase() !== "daytime") return;
      const v = Number(value);
      if (!Number.isFinite(v)) return;
      if (envBefore === null) envBefore = environment()?.choice ?? "shared";
      if (v < 0) {
        setEnvironmentChoice(envBefore);
        envBefore = null;
        return;
      }
      // the nearest of the fixed times this viewer has
      let best = "midday", bd = Infinity;
      for (const [k, t] of Object.entries(FIXED_TIMES)) {
        const d = Math.min(Math.abs(t - v), 1 - Math.abs(t - v));
        if (d < bd) {
          bd = d;
          best = k;
        }
      }
      setEnvironmentChoice(best);
    }),
    agent.on("rlv-setcam", (name, value) => {
      const n = name.toLowerCase();
      if (n === "mode") {
        if (value === "mouselook") setMouselook(true);
        else if (value === "thirdperson") setMouselook(false);
        else if (value === "reset") {
          setMouselook(false);
          world.resetView();
        }
      } else if (n === "fov") {
        const v = Number(value);
        if (Number.isFinite(v) && v > 0) world.baseFov = THREE.MathUtils.radToDeg(v);
      } else if (n === "focus") {
        // @setcam_focus:<uuid>[;<distance>[;<direction>]]=force
        const [id, dist] = value.split(";");
        if (!world.focusOnAvatar(id)) {
          for (const r of agent.regions.values()) {
            const o = r.getByUuid(id);
            const e = o && world.objects.get(world.key(r, o.localId));
            if (!e) continue;
            const p = new THREE.Vector3();
            e.group.getWorldPosition(p);
            world.focusOn(p);
            break;
          }
        }
        if (Number(dist) > 0) world.cam.distance = Number(dist);
      }
    }),
  ];

  /** Make the 3D view match the restrictions now in force. */
  function apply() {
    const cam = rlv.camera();
    world.refreshLabels();
    world.setVision(cam.vision);
    world.setTextureOverride(cam.texture);
    // the camera: @camdistmax:0 means mouselook, a minimum distance forbids it
    if (cam.maxDist === 0 && !agent.mouselook) setMouselook(true);
    if (cam.minDist > 0 && agent.mouselook) setMouselook(false);
  }

  apply();
  return {
    rlv,
    dispose() {
      for (const off of offs) if (typeof off === "function") off();
      rlv.hooks.getEnv = null;
      try {
        world.setVision(null);
        world.setTextureOverride(false);
      } catch {}
    },
  };
}
