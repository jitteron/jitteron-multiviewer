// Animation overrider compatible with the Firestorm AO (aoengine / aoset).
//
// AO sets live in inventory exactly where Firestorm keeps them, so a set made
// in Firestorm works here unchanged and the other way round:
//
//   My Inventory/#Firestorm/#AO/<set>[:SO][:SM][:DM][:**]/<state>[:CT<sec>][:CY][:RN]/
//     animation links, ordered by their description (a number)
//     <group>[:OR<n>]/   a "step" whose animations all play together
//     <track>:TR[:CT<sec>][:CY][:RN]/   animations layered over the whole state
//
//   set flags:   SO override sits · SM smart sit · DM no stand override in mouselook · ** default set
//   state flags: CT cycle time (s) · CY cycle · RN random order
//
// Like Firestorm, the overrider hooks the agent's own motion changes: when the
// simulator starts a default motion (stand, walk, fly, …) the AO starts its own
// animation instead, and the default one isn't played locally.
import { ASSET } from "./inventory.js";

// Default motions (llanimationstates.cpp)
export const ANIM = {
  STAND: "2408fe9e-df1d-1d7d-f4ff-1384fa7b350f",
  STAND_1: "15468e00-3400-bb66-cecc-646d7c14458e",
  STAND_2: "370f3a20-6ca6-9971-848c-9a01bc42ae3c",
  STAND_3: "42b46214-4b44-79ae-deb8-0df61424ff4b",
  STAND_4: "f22fed8b-a5ed-2c93-64d5-bdd8b93c889f",
  WALK: "6ed24bd8-91aa-4b12-ccc7-c97c857ab4e0",
  WALK_NEW: "33339176-7ddc-9397-94a4-bf3403cbc8f5",
  FEMALE_WALK: "f5fc7433-043d-e819-8298-f519a119b688",
  FEMALE_WALK_NEW: "d60c41d2-7c24-7074-d3fa-6101cea22a51",
  RUN: "05ddbff8-aaa9-92a1-2b74-8fe77a29b445",
  RUN_NEW: "1ab1b236-cd08-21e6-0cbc-0d923fc6eca2",
  FEMALE_RUN_NEW: "85995026-eade-5d78-d364-94a64512cb66",
  SIT: "1a5fe8ac-a804-8a5d-7cbd-56bd83184568",
  SIT_FEMALE: "b1709c8d-ecd3-54a1-4f28-d55ac0840782",
  SIT_GENERIC: "245f3c54-f1c0-bf2e-811f-46d8eeb386e7",
  SIT_GROUND: "1c7600d6-661f-b87b-efe2-d7421eb93c86",
  SIT_GROUND_CONSTRAINED: "1a2bd58e-87ff-0df8-0b4c-53e047b0bb6e",
  CROUCH: "201f3fdf-cb1f-dbec-201f-7333e328ae7c",
  CROUCHWALK: "47f5f6fb-22e5-ae44-f871-73aaaf4a6022",
  LAND: "7a17b059-12b2-41b1-570a-186368b6aa6f",
  MEDIUM_LAND: "f4f00d6e-b9fe-9292-f4cb-0ae06ea58d57",
  STANDUP: "3da1d753-028a-5446-24f3-9c9b856d9422",
  FALLDOWN: "666307d9-a860-572d-6fd4-c3ab8865c094",
  HOVER_DOWN: "20f063ea-8306-2562-0b07-5c853b37b31e",
  HOVER_UP: "62c5de58-cb33-5743-3d07-9e4cd4352864",
  FLY: "aec4610c-757f-bc4e-c092-c6e9caf18daf",
  FLYSLOW: "2b5a38b2-5e00-3a97-a495-4c826bc443e6",
  HOVER: "4ae8016b-31b9-03bb-c401-b1ea941db41d",
  JUMP: "2305bd75-1ca9-b03b-1faa-b176b8a8c49e",
  PRE_JUMP: "7a4e87fe-de39-6fcb-6223-024b00893244",
  TURNRIGHT: "2d6daa51-3192-6794-8e2e-a15f8338ec30",
  TURNLEFT: "56e0ba0d-4a9f-7f27-6117-32f2ebbf6135",
  TYPE: "c541c47f-e0c0-058b-ad1a-d6ae3a4584d9",
};

// State order, names (Firestorm name first, then ZHAO names) and the motion each replaces (aoset.cpp)
const STATES = [
  ["Standing|Stand.1|Stand.2|Stand.3", ANIM.STAND],
  ["Walking|Walk.N", ANIM.WALK],
  ["Running", ANIM.RUN],
  ["Sitting|Sit.N", ANIM.SIT],
  ["Sitting On Ground|Sit.G", ANIM.SIT_GROUND_CONSTRAINED],
  ["Crouching|Crouch", ANIM.CROUCH],
  ["Crouch Walking|Walk.C", ANIM.CROUCHWALK],
  ["Landing|Land.N", ANIM.LAND],
  ["Soft Landing", ANIM.MEDIUM_LAND],
  ["Standing Up|Stand.U", ANIM.STANDUP],
  ["Falling", ANIM.FALLDOWN],
  ["Flying Down|Hover.D", ANIM.HOVER_DOWN],
  ["Flying Up|Hover.U", ANIM.HOVER_UP],
  ["Flying|Fly.N", ANIM.FLY],
  ["Flying Slow", ANIM.FLYSLOW],
  ["Hovering|Hover.N", ANIM.HOVER],
  ["Jumping|Jump.N", ANIM.JUMP],
  ["Pre Jumping|Jump.P", ANIM.PRE_JUMP],
  ["Turning Right|Turn.R", ANIM.TURNRIGHT],
  ["Turning Left|Turn.L", ANIM.TURNLEFT],
  ["Typing", ANIM.TYPE],
  ["Floating|Swim.H", ANIM.HOVER], // underwater variants: picked by mapSwimming()
  ["Swimming Forward|Swim.N", ANIM.FLY],
  ["Swimming Up|Swim.U", ANIM.HOVER_UP],
  ["Swimming Down|Swim.D", ANIM.HOVER_DOWN],
  ["Always", null], // plays all the time, overrides nothing
];
export const S = {
  Standing: 0, Walking: 1, Running: 2, Sitting: 3, SittingOnGround: 4, Crouching: 5, CrouchWalking: 6, Landing: 7, SoftLanding: 8,
  StandingUp: 9, Falling: 10, FlyingDown: 11, FlyingUp: 12, Flying: 13, FlyingSlow: 14, Hovering: 15, Jumping: 16, PreJumping: 17,
  TurningRight: 18, TurningLeft: 19, Typing: 20, Floating: 21, SwimmingForward: 22, SwimmingUp: 23, SwimmingDown: 24, AlwaysPlay: 25,
};
export const STATE_NAMES = STATES.map(([n]) => n.split("|")[0]);

// States whose leftovers are cleaned up when another state starts (AOEngine::override)
const CLEANUP = [S.Standing, S.Walking, S.Running, S.Sitting, S.SittingOnGround, S.Crouching, S.CrouchWalking, S.Falling, S.FlyingDown, S.FlyingUp, S.Flying, S.FlyingSlow, S.Hovering, S.Jumping, S.TurningRight, S.TurningLeft, S.Floating, S.SwimmingForward, S.SwimmingUp, S.SwimmingDown];
// Motions the simulator needs to keep seeing; the AO plays on top of them
const TRANSIENT = new Set([ANIM.SIT_GROUND, ANIM.SIT_GROUND_CONSTRAINED, ANIM.PRE_JUMP, ANIM.STANDUP, ANIM.LAND, ANIM.MEDIUM_LAND]);

const NULL_UUID = "00000000-0000-0000-0000-000000000000";

function newState(num) {
  const [names, remap] = STATES[num];
  const alts = names.split("|");
  return { num, name: alts[0], alts, remap, folderId: null, cycle: false, random: false, cycleTime: 0, steps: [], tracks: [], cur: 0, curIds: [] };
}

function parseFlags(name) {
  const [base, ...flags] = String(name).split(":");
  return { base, flags };
}

/** Insert by sort order like the desktop viewer: unknown (-1) goes last, equal orders keep arrival order. */
function insertSorted(list, entry) {
  if (entry.order === -1) return list.push(entry);
  const i = list.findIndex((x) => x.order > entry.order);
  if (i < 0) list.push(entry);
  else list.splice(i, 0, entry);
}

export class AOEngine {
  constructor(agent) {
    this.agent = agent;
    this.sets = [];
    this.current = null;
    this.defaultSet = null;
    this.folderId = null;
    this.loaded = false;
    this.loading = null;
    const p = this.prefs();
    this.enabled = p.enabled ?? true;
    this.standsEnabled = p.stands ?? true;
    this.lastMotion = null;
    this.lastOverridden = null;
    this.ignoreStopOnce = null;
    this.transitionId = null;
    this.underWater = false;
    this.inMouselookState = false;
    this.signaled = new Set(); // our own animations as last reported by the simulator
    this.overridden = new Set(); // default motions currently replaced (not played locally)
    this.sources = new Map(); // animation id -> source object id
    this.cycleTimer = null;
    this.trackTimers = [];
    this.alwaysTimers = [];
    this.activeTrackState = null;
    this.activeAlwaysState = null;
    this.sitCancelTimer = null;
    this.listeners = new Set();
  }

  // ---- persistence / notifications --------------------------------------------
  prefs() {
    try {
      return JSON.parse(localStorage.getItem(`jitteron.ao.${this.agent.agentId}`) || "{}");
    } catch {
      return {};
    }
  }
  savePrefs() {
    try {
      localStorage.setItem(`jitteron.ao.${this.agent.agentId}`, JSON.stringify({ enabled: this.enabled, stands: this.standsEnabled, set: this.current?.name || null }));
    } catch {}
  }
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  changed() {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    }
  }

  send(id, start) {
    if (!id || id === NULL_UUID) return;
    const r = this.agent.region;
    if (!r?.circuit) return;
    r.circuit.send("AgentAnimation", { AgentData: { AgentID: this.agent.agentId, SessionID: this.agent.sessionId }, AnimationList: [{ AnimID: id, StartAnim: !!start }], PhysicalAvatarEventList: [] }, true);
  }

  // ---- loading the #AO folder ---------------------------------------------------
  /** Find #Firestorm/#AO, fetch it and build the sets. Safe to call again to reload. */
  load(force = false) {
    if (this.loading) return this.loading;
    this.loading = this.doLoad(force).finally(() => (this.loading = null));
    return this.loading;
  }

  async doLoad(force) {
    const inv = this.agent.inventory;
    if (!inv) return;
    const mine = [...inv.folders.values()].filter((f) => !f.library);
    const fsRoot = mine.find((f) => f.name === "#Firestorm" && f.parent === inv.root) || mine.find((f) => f.name === "#Firestorm");
    if (fsRoot) await inv.fetch(fsRoot.id, force).catch(() => {});
    const ao = fsRoot && [...inv.kids(fsRoot.id).folders].map((id) => inv.folders.get(id)).find((f) => f?.name === "#AO");
    if (!ao) {
      this.folderId = null;
      this.sets = [];
      this.loaded = true;
      this.changed();
      return;
    }
    this.folderId = ao.id;
    // #AO / set / state / group-or-track: four folder levels
    let level = [ao.id];
    for (let depth = 0; depth < 4 && level.length; depth++) {
      await Promise.all(level.map((id) => inv.fetch(id, force).catch(() => {})));
      level = level.flatMap((id) => [...inv.kids(id).folders]);
    }
    // links whose target isn't loaded yet
    const missing = new Set();
    const walk = (id) => {
      const k = inv.kids(id);
      for (const i of k.items) {
        const it = inv.items.get(i);
        if (it?.type === ASSET.LINK && !inv.items.has(it.assetId)) missing.add(it.assetId);
      }
      for (const c of k.folders) walk(c);
    };
    walk(ao.id);
    const ids = [...missing];
    for (let i = 0; i < ids.length; i += 50) await inv.fetchItems(ids.slice(i, i + 50)).catch(() => {});
    this.build(ao.id);
  }

  /** Read animations (links, or plain animations) from one folder, in sort order. */
  readAnimations(folderId) {
    const inv = this.agent.inventory;
    const out = [];
    const seen = new Set();
    for (const i of inv.kids(folderId).items) {
      const it = inv.items.get(i);
      if (!it) continue;
      let assetId = null;
      if (it.type === ASSET.LINK) {
        const target = inv.items.get(it.assetId);
        if (target?.type === ASSET.ANIMATION) assetId = target.assetId;
      } else if (it.type === ASSET.ANIMATION) assetId = it.assetId;
      if (!assetId || assetId === NULL_UUID || seen.has(assetId)) continue;
      seen.add(assetId);
      const n = parseInt(it.desc, 10);
      insertSorted(out, { name: it.name, assetId, itemId: it.id, order: Number.isFinite(n) ? n : -1 });
    }
    return out;
  }

  build(aoId) {
    const inv = this.agent.inventory;
    const wasCurrent = this.current?.name || this.prefs().set;
    this.stopEverything();
    this.sets = [];
    this.defaultSet = null;
    for (const sid of inv.kids(aoId).folders) {
      const sf = inv.folders.get(sid);
      if (!sf?.name) continue;
      const { base, flags } = parseFlags(sf.name);
      if (!base) continue;
      const set = { name: base, folderId: sid, sitOverride: flags.includes("SO"), smart: flags.includes("SM"), dmStand: flags.includes("DM"), motion: null, states: STATES.map((_, i) => newState(i)) };
      if (flags.includes("**")) this.defaultSet = set;
      for (const stid of inv.kids(sid).folders) {
        const stf = inv.folders.get(stid);
        const { base: sname, flags: sflags } = parseFlags(stf?.name || "");
        const state = set.states.find((s) => s.alts.includes(sname));
        if (!state) continue;
        state.folderId = stid;
        for (const f of sflags) {
          if (f === "CY") state.cycle = true;
          else if (f === "RN") state.random = true;
          else if (f.startsWith("CT")) state.cycleTime = parseFloat(f.slice(2)) || 0;
        }
        for (const a of this.readAnimations(stid)) insertSorted(state.steps, { name: a.name, order: a.order, members: [a] });
        for (const gid of inv.kids(stid).folders) {
          const gf = inv.folders.get(gid);
          const { base: gname, flags: gflags } = parseFlags(gf?.name || "");
          if (gflags.includes("TR")) {
            const track = { name: gname, cycle: gflags.includes("CY"), random: gflags.includes("RN"), cycleTime: 0, anims: this.readAnimations(gid), cur: 0, curId: null };
            const ct = gflags.find((f) => f.startsWith("CT"));
            if (ct) track.cycleTime = parseFloat(ct.slice(2)) || 0;
            state.tracks.push(track);
          } else {
            const members = this.readAnimations(gid);
            if (!members.length) continue;
            const or = gflags.find((f) => f.startsWith("OR"));
            const n = or ? parseInt(or.slice(2), 10) : NaN;
            insertSorted(state.steps, { name: gname, order: Number.isFinite(n) ? n : -1, members, group: true });
          }
        }
      }
      this.sets.push(set);
    }
    this.sets.sort((a, b) => a.name.localeCompare(b.name));
    this.current = this.defaultSet || this.sets.find((s) => s.name === wasCurrent) || this.sets[0] || null;
    this.loaded = true;
    this.changed();
    this.enable(this.enabled);
  }

  // ---- state lookup ---------------------------------------------------------------
  mapSwimming(motion) {
    const s = this.current;
    if (motion === ANIM.HOVER) return s.states[S.Floating];
    if (motion === ANIM.FLY) return s.states[S.SwimmingForward];
    if (motion === ANIM.HOVER_UP) return s.states[S.SwimmingUp];
    if (motion === ANIM.HOVER_DOWN) return s.states[S.SwimmingDown];
    return null;
  }

  stateFor(motion) {
    if (!this.current || !motion) return null;
    const def = this.current.states.find((s) => s.remap === motion) || null;
    if (!this.underWater) return def;
    const m = this.mapSwimming(motion);
    return m && m.steps.length ? m : def;
  }

  animationsFor(state) {
    const n = state.steps.length;
    if (!n) return [];
    if (state.cycle) state.cur = state.random ? Math.floor(Math.random() * n) : (state.cur + 1) % n;
    if (state.cur >= n) state.cur = 0;
    return state.steps[state.cur].members.map((m) => m.assetId);
  }

  trackAnimation(track) {
    const n = track.anims.length;
    if (!n) return null;
    if (track.cycle) track.cur = track.random ? Math.floor(Math.random() * n) : (track.cur + 1) % n;
    if (track.cur >= n) track.cur = 0;
    return track.anims[track.cur].assetId;
  }

  // ---- playing ---------------------------------------------------------------------
  stopCurrent(state, skipFirst = false) {
    state.curIds.forEach((id, i) => {
      if (!(skipFirst && i === 0)) this.send(id, false);
    });
    state.curIds = [];
  }

  swap(state, animations) {
    const old = state.curIds;
    if (animations.length === old.length && animations.every((a, i) => a === old[i])) return false;
    state.curIds = animations;
    for (const a of animations) if (!old.includes(a)) this.send(a, true);
    for (const a of old) if (!animations.includes(a)) this.send(a, false);
    return true;
  }

  stopStandVariants() {
    for (const id of [ANIM.STAND_1, ANIM.STAND_2, ANIM.STAND_3, ANIM.STAND_4]) this.send(id, false);
  }

  isSeated() {
    const self = this.agent.region?.byUuid && this.agent.region.objects.get(this.agent.region.byUuid.get(this.agent.agentId));
    return !!self?.parentId;
  }

  stopSitVariants() {
    this.send(ANIM.SIT_FEMALE, false);
    this.send(ANIM.SIT_GENERIC, false);
    if (this.isSeated()) return; // scripted seats may use ground sits themselves
    this.send(ANIM.SIT_GROUND, false);
    this.send(ANIM.SIT_GROUND_CONSTRAINED, false);
  }

  /** Smart sit: the seat plays its own animation (a source that's neither us nor an attachment). */
  foreignAnimations() {
    if (!this.current?.smart) return false;
    const region = this.agent.region;
    const self = region?.objects.get(region.byUuid.get(this.agent.agentId));
    if (!self?.parentId) return false;
    let seat = region.objects.get(self.parentId);
    while (seat?.parentId && region.objects.get(seat.parentId)) seat = region.objects.get(seat.parentId);
    for (const [anim, src] of this.sources) {
      if (!src || src === this.agent.agentId || !this.signaled.has(anim)) continue;
      let o = region.objects.get(region.byUuid.get(src));
      if (!o) continue;
      let root = o;
      let attachment = false;
      while (root.parentId) {
        const p = region.objects.get(root.parentId);
        if (!p) break;
        if (p.pcode === 47) attachment = true;
        root = p;
      }
      if (!attachment && root === seat) return true;
    }
    return false;
  }

  checkSitCancel() {
    if (!this.foreignAnimations()) return;
    const st = this.current?.states[S.Sitting];
    if (st && st.curIds.length) {
      this.stopCurrent(st);
      this.send(ANIM.SIT_GENERIC, false);
      this.stopCycleTimer();
      this.stopTracks();
      this.overridden.delete(ANIM.SIT);
      this.changed();
    }
  }

  // ---- timers ----------------------------------------------------------------------
  stopCycleTimer() {
    clearInterval(this.cycleTimer);
    this.cycleTimer = null;
  }
  startCycleTimer(state) {
    this.stopCycleTimer();
    if (state.cycleTime > 0) this.cycleTimer = setInterval(() => this.cycle("any"), state.cycleTime * 1000);
  }

  startTracks(state) {
    this.stopTracks();
    if (!state || !this.enabled) return;
    state.tracks.forEach((track) => {
      if (!track.anims.length) return;
      track.curId = this.trackAnimation(track);
      if (!track.curId) return;
      this.send(track.curId, true);
      if (track.cycle && track.cycleTime > 0 && track.anims.length > 1) this.trackTimers.push(setInterval(() => this.trackTick(track), track.cycleTime * 1000));
    });
    this.activeTrackState = state;
  }
  stopTracks() {
    this.trackTimers.forEach(clearInterval);
    this.trackTimers = [];
    if (!this.activeTrackState) return;
    for (const t of this.activeTrackState.tracks) {
      if (t.curId) this.send(t.curId, false);
      t.curId = null;
    }
    this.activeTrackState = null;
  }
  trackTick(track) {
    if (!this.enabled) return;
    const old = track.curId;
    const next = this.trackAnimation(track);
    if (next === old) return;
    track.curId = next;
    if (next) this.send(next, true);
    if (old) this.send(old, false);
    this.changed();
  }

  startAlways() {
    const state = this.enabled && this.current ? this.current.states[S.AlwaysPlay] : null;
    if (state && state === this.activeAlwaysState) return;
    this.stopAlways();
    if (!state || (!state.steps.length && !state.tracks.length)) return;
    if (state.steps.length) {
      state.curIds = this.animationsFor(state);
      for (const a of state.curIds) this.send(a, true);
    }
    for (const t of state.tracks) {
      t.curId = this.trackAnimation(t);
      if (t.curId) this.send(t.curId, true);
    }
    this.activeAlwaysState = state;
    if (state.cycle && state.cycleTime > 0 && state.steps.length > 1) this.alwaysTimers.push(setInterval(() => this.swap(state, this.animationsFor(state)) && this.changed(), state.cycleTime * 1000));
    for (const t of state.tracks) if (t.cycle && t.cycleTime > 0 && t.anims.length > 1) this.alwaysTimers.push(setInterval(() => this.trackTick(t), t.cycleTime * 1000));
  }
  stopAlways() {
    this.alwaysTimers.forEach(clearInterval);
    this.alwaysTimers = [];
    const st = this.activeAlwaysState;
    if (!st) return;
    this.stopCurrent(st);
    for (const t of st.tracks) {
      if (t.curId) this.send(t.curId, false);
      t.curId = null;
    }
    this.activeAlwaysState = null;
  }

  // ---- the overrider (AOEngine::override) -------------------------------------------
  /** Returns the animation to start/stop in place of `motion`, or null to let the default motion play. */
  override(motion, start) {
    if (!this.enabled || !this.current) {
      // remember what's playing so enabling later can take over
      if (start) {
        const st = this.current ? this.stateFor(motion) : null;
        if (st || (!this.current && STATES.some(([, r]) => r === motion))) {
          this.lastMotion = motion;
          if (st?.steps.length) this.lastOverridden = motion;
        }
      }
      return null;
    }
    if (!start && motion === this.ignoreStopOnce) {
      this.ignoreStopOnce = null;
      if (motion === ANIM.SIT) this.send(ANIM.SIT_GENERIC, false);
      return null;
    }
    const state = this.stateFor(motion);
    if (!state) return null;

    if (motion !== ANIM.TYPE) {
      for (const n of CLEANUP) {
        const other = this.current.states[n];
        if (other !== state && other.curIds.length) this.stopCurrent(other);
      }
    }

    let animation = null;
    this.stopCycleTimer();
    if (start) {
      if (motion !== ANIM.TYPE) this.stopTracks();
      this.lastMotion = motion;
      if (this.current.dmStand && motion === ANIM.STAND && this.inMouselookState) return null;
      if (!this.standsEnabled && (motion === ANIM.STAND || motion === ANIM.TURNRIGHT || motion === ANIM.TURNLEFT)) return null;
      if (!this.current.sitOverride && motion === ANIM.SIT) return null;
      if ((motion === ANIM.SIT_GROUND || motion === ANIM.SIT_GROUND_CONSTRAINED) && this.isSeated()) return null;
      if (state.steps.length) this.lastOverridden = motion;
      if (motion !== ANIM.TYPE) this.current.motion = motion;
      const animations = this.animationsFor(state);
      if (state.curIds.length) this.stopCurrent(state);
      state.curIds = animations;
      animation = animations[0] || null;
      this.startCycleTimer(state);
      if (motion === ANIM.SIT) {
        // a plain sit underneath covers the cycle points without retriggering the overrider
        this.send(ANIM.SIT_GENERIC, true);
        if (this.current.smart) {
          clearTimeout(this.sitCancelTimer);
          this.sitCancelTimer = setTimeout(() => this.checkSitCancel(), 1000);
        }
      } else if (TRANSIENT.has(motion)) {
        for (const a of animations) this.send(a, true);
        return null;
      }
      for (const a of animations.slice(1)) this.send(a, true);
      if (motion !== ANIM.TYPE) this.startTracks(state);
    } else {
      if (motion === this.transitionId) {
        this.transitionId = null;
        return null;
      }
      this.transitionId = null;
      animation = state.curIds[0] || null;
      if (motion === ANIM.TYPE) {
        this.stopCurrent(state, true);
        const prev = this.stateFor(this.lastMotion);
        if (prev) this.startCycleTimer(prev);
        return animation;
      }
      if (motion === ANIM.SIT) this.stopSitVariants();
      if (motion !== this.current.motion) {
        this.stopCurrent(state, true);
        return animation;
      }
      this.current.motion = null;
      this.stopTracks();
      if (TRANSIENT.has(motion)) {
        this.stopCurrent(state);
        this.startCycleTimer(state);
        return null;
      }
      this.stopCurrent(state, true);
    }
    return animation;
  }

  /** Our own AvatarAnimation list changed: start/stop motions like LLVOAvatar::processAnimationStateChanges. */
  handleSelfAnimations(ids, sources) {
    if (sources) this.sources = sources;
    const now = new Set(ids);
    const started = ids.filter((id) => !this.signaled.has(id));
    const stopped = [...this.signaled].filter((id) => !now.has(id));
    this.signaled = now;
    for (const id of stopped) {
      // the AO stopped this default motion itself when taking over: its override keeps playing
      const own = this.enabled && id === this.ignoreStopOnce;
      const r = this.override(id, false);
      if (r) this.send(r, false);
      if (!own) this.overridden.delete(id);
    }
    for (const id of started) {
      const r = this.override(id, true);
      if (r) {
        this.send(r, true);
        this.overridden.add(id);
      }
    }
    if (started.length || stopped.length) this.changed();
  }

  // ---- controls -----------------------------------------------------------------
  enable(on) {
    this.enabled = !!on;
    this.savePrefs();
    if (!this.current) return this.changed();
    const state = this.stateFor(this.lastMotion);
    if (this.enabled) {
      this.startAlways();
      if (state && state.steps.length) {
        const sits = [ANIM.SIT_GROUND, ANIM.SIT_GROUND_CONSTRAINED, ANIM.SIT];
        if (this.lastOverridden && !sits.includes(this.lastOverridden)) this.send(this.lastOverridden, false);
        const animation = this.override(this.lastMotion, true);
        if (animation) {
          if (this.lastMotion === ANIM.STAND) {
            if (!this.standsEnabled) return this.changed();
            this.stopStandVariants();
          } else if (this.lastMotion === ANIM.WALK) {
            for (const id of [ANIM.WALK_NEW, ANIM.FEMALE_WALK, ANIM.FEMALE_WALK_NEW]) this.send(id, false);
          } else if (this.lastMotion === ANIM.RUN) {
            for (const id of [ANIM.RUN_NEW, ANIM.FEMALE_RUN_NEW]) this.send(id, false);
          } else if (this.lastMotion === ANIM.SIT) {
            this.stopSitVariants();
            this.send(ANIM.SIT_GENERIC, true);
          }
          this.send(animation, true);
          this.overridden.add(this.lastMotion);
          // the simulator will report the default motion as stopped; don't let that stop the override
          this.ignoreStopOnce = this.lastMotion;
        }
      }
    } else {
      if (this.lastOverridden === ANIM.SIT) this.send(ANIM.SIT_GENERIC, false);
      this.stopEverything();
      if (this.lastMotion && (this.lastOverridden !== ANIM.SIT || !this.foreignAnimations())) this.send(this.lastMotion, true);
    }
    this.changed();
  }

  stopEverything() {
    this.stopTracks();
    this.stopAlways();
    this.stopCycleTimer();
    for (const set of this.sets) for (const st of set.states) if (st.curIds.length) this.stopCurrent(st);
    this.overridden.clear();
  }

  enableStands(on) {
    this.standsEnabled = !!on;
    this.savePrefs();
    this.enable(this.enabled);
  }

  /** Manual or timed cycling (AOEngine::cycle). mode: "any" (timer), "next", "previous". */
  cycle(mode = "next") {
    if (!this.enabled || !this.current) return;
    if (this.lastMotion === ANIM.SIT && !this.current.sitOverride) return;
    if (this.lastMotion === ANIM.STAND && this.current.dmStand && this.inMouselookState) return;
    const state = this.stateFor(this.lastMotion);
    if (!state || !state.steps.length) return;
    if (!state.cycle && mode === "any") return;
    let animations;
    if (mode === "any") animations = this.animationsFor(state);
    else {
      const n = state.steps.length;
      state.cur = mode === "previous" ? (state.cur + n - 1) % n : (state.cur + 1) % n;
      animations = state.steps[state.cur].members.map((m) => m.assetId);
    }
    if (this.swap(state, animations)) {
      if (mode !== "any") this.startCycleTimer(state);
      this.changed();
    }
  }

  selectSet(name) {
    const set = this.sets.find((s) => s.name === name);
    if (!set || set === this.current) return;
    const wasEnabled = this.enabled;
    if (wasEnabled) this.enable(false);
    this.current = set;
    this.savePrefs();
    if (wasEnabled) this.enable(true);
    else this.changed();
  }

  /** Switch to swimming states and back when crossing the water line (AOEngine::checkBelowWater). */
  checkBelowWater(under) {
    if (this.underWater === under) return;
    const mapped = this.current && this.lastMotion ? this.mapSwimming(this.lastMotion) : null;
    if (!mapped || !mapped.steps.length) {
      this.underWater = under;
      return;
    }
    let id = this.override(this.lastMotion, false) || this.lastMotion;
    this.send(id, false);
    if (!this.underWater) this.transitionId = id;
    this.underWater = under;
    id = this.override(this.lastMotion, true) || this.lastMotion;
    this.send(id, true);
    this.changed();
  }

  inMouselook(on) {
    if (this.inMouselookState === on) return;
    this.inMouselookState = on;
    if (!this.current?.dmStand || !this.enabled || this.lastMotion !== ANIM.STAND) return;
    if (on) {
      const st = this.current.states[S.Standing];
      if (st.curIds.length) this.stopCurrent(st);
      this.stopTracks();
      this.overridden.delete(ANIM.STAND);
      this.send(ANIM.STAND, true);
    } else {
      this.stopStandVariants();
      const a = this.override(ANIM.STAND, true);
      if (a) {
        this.send(a, true);
        this.overridden.add(ANIM.STAND);
      }
    }
    this.changed();
  }

  // ---- set options, saved in the folder name like Firestorm ------------------------
  setFolderName(set) {
    return set.name + (set.sitOverride ? ":SO" : "") + (set.smart ? ":SM" : "") + (set.dmStand ? ":DM" : "") + (set === this.defaultSet ? ":**" : "");
  }
  saveSet(set) {
    try {
      this.agent.inventory.renameFolder(set.folderId, this.setFolderName(set));
    } catch (e) {
      console.warn("[ao] could not save set options", e);
    }
  }
  setOption(key, value) {
    const set = this.current;
    if (!set) return;
    set[key] = !!value;
    this.saveSet(set);
    if (key === "sitOverride" && this.lastMotion === ANIM.SIT && this.enabled) {
      // re-evaluate the current sit like toggling the AO
      this.enable(false);
      this.enable(true);
    }
    this.changed();
  }

  /** What the panel shows: current state and the playing animation's name. */
  status() {
    const state = this.stateFor(this.lastMotion);
    const step = state && state.curIds.length ? state.steps[state.cur] : null;
    return { state: state?.name || null, animation: step?.name || null, steps: state?.steps.length || 0 };
  }

  /** Default motions currently replaced: the renderer doesn't play these for our own avatar. */
  isOverridden(id) {
    return this.enabled && this.overridden.has(id);
  }
}
