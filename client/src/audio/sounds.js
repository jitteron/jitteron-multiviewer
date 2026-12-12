// In-world sounds, as the desktop viewer plays them: sounds attached to objects
// (llLoopSound / llPlaySound, from ObjectUpdate and AttachedSound), triggered
// one-shots at a point (llTriggerSound, collisions: SoundTrigger) and preloads.
// Sound assets are Ogg Vorbis, decoded by Web Audio and played through a
// PannerNode at the emitting object, heard from the camera.

// Sound flags (llsound flags in the desktop viewer)
export const SOUND_FLAG = { LOOP: 0x01, SYNC_MASTER: 0x02, SYNC_SLAVE: 0x04, SYNC_PENDING: 0x08, QUEUE: 0x10, STOP: 0x20 };

const NULL = "00000000-0000-0000-0000-000000000000";
const MAX_VOICES = 48; // sounds playing at once; the farthest give way
const MAX_HEAR_M = 100; // nothing beyond this is played
const REF_DISTANCE = 1.5; // full volume up to here, then 1/d like the desktop viewer's rolloff
const MAX_BUFFERS = 200; // decoded sounds kept

export class SoundEngine {
  /**
   * @param {object} o
   * @param {(id: string) => Promise<Uint8Array>} o.fetchSound  downloads a sound asset
   * @param {(region, objectId: string) => {x,y,z}|null} o.locate  scene position of an object (null while unknown)
   * @param {(region) => {x,y}} o.regionOffset  scene offset of a region's SW corner
   */
  constructor({ fetchSound, locate, regionOffset }) {
    this.fetchSound = fetchSound;
    this.locate = locate;
    this.regionOffset = regionOffset;
    this.ctx = null;
    this.out = null; // master gain
    this.volume = 1;
    this.muted = false;
    this.buffers = new Map(); // sound id -> Promise<AudioBuffer|null>
    this.attached = new Map(); // `${handle}:${objectId}` -> voice
    this.oneShots = new Set();
    this.unlock = () => this.resume();
    for (const ev of ["pointerdown", "keydown", "touchstart"]) addEventListener(ev, this.unlock, { capture: true, passive: true });
  }

  /** The AudioContext, created on first use; browsers start it suspended until a click or key. */
  context() {
    if (this.ctx) return this.ctx;
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    this.ctx = new AC();
    this.out = this.ctx.createGain();
    this.out.connect(this.ctx.destination);
    this.applyVolume();
    return this.ctx;
  }

  resume() {
    const ctx = this.context();
    if (ctx?.state === "suspended") ctx.resume().catch(() => {});
  }

  setVolume(v, muted = this.muted) {
    this.volume = Math.max(0, Math.min(1, v));
    this.muted = muted;
    this.applyVolume();
  }

  applyVolume() {
    if (this.out) this.out.gain.value = this.muted ? 0 : this.volume;
  }

  /** Decoded sound (cached). Resolves to null when it can't be fetched or decoded. */
  buffer(id) {
    let p = this.buffers.get(id);
    if (p) {
      // most recently used last
      this.buffers.delete(id);
      this.buffers.set(id, p);
      return p;
    }
    const ctx = this.context();
    if (!ctx) return Promise.resolve(null);
    p = this.fetchSound(id)
      .then((bytes) => ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)))
      .catch((e) => {
        console.warn(`[sound] ${id}: ${e?.message || e}`);
        setTimeout(() => this.buffers.get(id) === p && this.buffers.delete(id), 60_000); // try again later
        return null;
      });
    this.buffers.set(id, p);
    while (this.buffers.size > MAX_BUFFERS) this.buffers.delete(this.buffers.keys().next().value);
    return p;
  }

  preload(id) {
    if (id && id !== NULL) this.buffer(id);
  }

  // -------------------------------------------------------------------------
  // Attached sounds
  // -------------------------------------------------------------------------
  /**
   * A sound on an object. `explicit` is an AttachedSound message (always
   * plays); from an ObjectUpdate a one-shot plays only when the object's sound
   * changed, so walking up to an object doesn't replay an old llPlaySound.
   */
  setAttached(region, objectId, { soundId, gain = 1, flags = 0, radius = 0 }, { explicit = false, isNew = false } = {}) {
    const key = `${region.handle}:${objectId}`;
    const v = this.attached.get(key);
    if (!soundId || soundId === NULL || flags & SOUND_FLAG.STOP) {
      if (v) this.stopVoice(v);
      return;
    }
    const loop = !!(flags & SOUND_FLAG.LOOP);
    if (v && v.soundId === soundId && (loop ? v.loop : !explicit)) {
      // the same sound again: just the volume / radius
      v.gain = gain;
      v.radius = radius;
      return;
    }
    if (!loop && !explicit && (isNew || v?.lastOneShot === soundId)) {
      if (v) v.lastOneShot = soundId;
      return;
    }
    if (v && flags & SOUND_FLAG.QUEUE && v.node && !v.ended) {
      // llSetSoundQueueing: start after the current one (a loop finishes its pass)
      v.queued = { soundId, gain, flags, radius };
      v.node.loop = false;
      return;
    }
    if (v) this.stopVoice(v);
    this.startAttached(key, region, objectId, { soundId, gain, loop, radius });
  }

  startAttached(key, region, objectId, { soundId, gain, loop, radius }) {
    const v = { key, region, objectId, soundId, gain, loop, radius, node: null, panner: null, amp: null, ended: false, lastOneShot: loop ? null : soundId, queued: null };
    this.attached.set(key, v);
    this.buffer(soundId).then((buf) => {
      if (this.attached.get(key) !== v || !buf) return;
      const pos = this.locate(region, objectId);
      if (!pos) {
        // the object isn't drawn yet: loops wait for it, one-shots are dropped
        if (loop) v.waiting = buf;
        else this.attached.delete(key);
        return;
      }
      this.play(v, buf, pos);
    });
  }

  play(v, buf, pos) {
    const ctx = this.ctx;
    v.waiting = null;
    v.node = ctx.createBufferSource();
    v.node.buffer = buf;
    v.node.loop = v.loop;
    v.amp = ctx.createGain();
    v.panner = makePanner(ctx);
    setPannerPosition(v.panner, pos);
    v.node.connect(v.amp).connect(v.panner).connect(this.out);
    this.applyGain(v, pos);
    v.node.onended = () => {
      if (v.ended) return;
      v.ended = true;
      v.node = null;
      disconnect(v);
      const q = v.queued;
      if (this.attached.get(v.key) !== v) return;
      if (q) {
        this.attached.delete(v.key);
        this.startAttached(v.key, v.region, v.objectId, { ...q, loop: !!(q.flags & SOUND_FLAG.LOOP) });
        const nv = this.attached.get(v.key);
        if (nv) nv.lastOneShot = v.lastOneShot;
      } else if (!v.loop) {
        // keep what played, so the next ObjectUpdate doesn't repeat it
        v.panner = v.amp = null;
      }
    };
    v.node.start();
  }

  setGain(region, objectId, gain) {
    const v = this.attached.get(`${region.handle}:${objectId}`);
    if (v) v.gain = gain;
  }

  stopVoice(v) {
    if (this.attached.get(v.key) === v) this.attached.delete(v.key);
    v.ended = true;
    try {
      v.node?.stop();
    } catch {}
    v.node = null;
    disconnect(v);
  }

  /** An object left: its sounds stop. */
  objectRemoved(region, objectId) {
    const v = this.attached.get(`${region.handle}:${objectId}`);
    if (v) this.stopVoice(v);
  }

  /** A region went away (teleport, disconnect): stop everything it was playing. */
  regionRemoved(region) {
    for (const v of [...this.attached.values()]) if (v.region === region) this.stopVoice(v);
  }

  stopAll() {
    for (const v of [...this.attached.values()]) this.stopVoice(v);
    for (const s of [...this.oneShots]) {
      try {
        s.node.stop();
      } catch {}
    }
    this.oneShots.clear();
  }

  // -------------------------------------------------------------------------
  // Triggered sounds
  // -------------------------------------------------------------------------
  /** llTriggerSound / collision sounds: a one-shot at a region position. */
  trigger(region, position, soundId, gain = 1) {
    if (!soundId || soundId === NULL || !position) return;
    const ctx = this.context();
    if (!ctx || ctx.state !== "running") return; // nobody can hear it yet; don't let them pile up
    const off = this.regionOffset(region);
    const pos = { x: position[0] + off.x, y: position[1] + off.y, z: position[2] };
    if (this.listener && dist(pos, this.listener) > MAX_HEAR_M) return;
    this.buffer(soundId).then((buf) => {
      if (!buf || this.oneShots.size >= MAX_VOICES) return;
      const s = { node: ctx.createBufferSource(), amp: ctx.createGain(), panner: makePanner(ctx), gain, pos, radius: 0 };
      s.node.buffer = buf;
      setPannerPosition(s.panner, pos);
      s.node.connect(s.amp).connect(s.panner).connect(this.out);
      this.applyGain(s, pos);
      s.node.onended = () => {
        this.oneShots.delete(s);
        disconnect(s);
      };
      this.oneShots.add(s);
      s.node.start();
    });
  }

  // -------------------------------------------------------------------------
  // Per frame: the listener follows the camera, sounds follow their objects
  // -------------------------------------------------------------------------
  update(camera) {
    const p = camera.position;
    this.listener = { x: p.x, y: p.y, z: p.z };
    const ctx = this.ctx;
    if (!ctx) return;
    const L = ctx.listener;
    const fwd = camera.getWorldDirection(this.tmpDir ??= p.clone());
    const up = (this.tmpUp ??= p.clone()).copy(camera.up).applyQuaternion(camera.quaternion);
    if (L.positionX) {
      const t = ctx.currentTime;
      L.positionX.setValueAtTime(p.x, t);
      L.positionY.setValueAtTime(p.y, t);
      L.positionZ.setValueAtTime(p.z, t);
      L.forwardX.setValueAtTime(fwd.x, t);
      L.forwardY.setValueAtTime(fwd.y, t);
      L.forwardZ.setValueAtTime(fwd.z, t);
      L.upX.setValueAtTime(up.x, t);
      L.upY.setValueAtTime(up.y, t);
      L.upZ.setValueAtTime(up.z, t);
    } else {
      L.setPosition(p.x, p.y, p.z);
      L.setOrientation(fwd.x, fwd.y, fwd.z, up.x, up.y, up.z);
    }
    let playing = 0;
    for (const v of this.attached.values()) {
      if (v.waiting) {
        const pos = this.locate(v.region, v.objectId);
        if (pos) this.play(v, v.waiting, pos);
        continue;
      }
      if (!v.panner) continue;
      const pos = this.locate(v.region, v.objectId);
      if (!pos) continue;
      setPannerPosition(v.panner, pos);
      this.applyGain(v, pos);
      if (v.amp.gain.value > 0) playing++;
    }
    // too many at once: silence the farthest loops
    if (playing > MAX_VOICES) {
      const loud = [...this.attached.values()].filter((v) => v.panner && v.amp.gain.value > 0 && v.pos).sort((a, b) => dist(a.pos, this.listener) - dist(b.pos, this.listener));
      for (const v of loud.slice(MAX_VOICES)) v.amp.gain.value = 0;
    }
  }

  /** Volume from the sound's gain, silent beyond its cutoff radius or out of hearing range. */
  applyGain(v, pos) {
    v.pos = pos;
    const d = this.listener ? dist(pos, this.listener) : 0;
    const out = d > MAX_HEAR_M || (v.radius > 0 && d > v.radius) ? 0 : Math.max(0, Math.min(1, v.gain));
    if (v.amp.gain.value !== out) v.amp.gain.value = out;
  }

  dispose() {
    this.stopAll();
    for (const ev of ["pointerdown", "keydown", "touchstart"]) removeEventListener(ev, this.unlock, { capture: true });
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}

function makePanner(ctx) {
  const p = ctx.createPanner();
  p.panningModel = "HRTF";
  p.distanceModel = "inverse";
  p.refDistance = REF_DISTANCE;
  p.rolloffFactor = 1;
  p.maxDistance = MAX_HEAR_M;
  return p;
}

function setPannerPosition(p, pos) {
  if (p.positionX) {
    p.positionX.value = pos.x;
    p.positionY.value = pos.y;
    p.positionZ.value = pos.z;
  } else p.setPosition(pos.x, pos.y, pos.z);
}

function disconnect(v) {
  for (const n of [v.node, v.amp, v.panner]) {
    try {
      n?.disconnect();
    } catch {}
  }
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
