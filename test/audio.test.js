import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

// ---------------------------------------------------------------------------
// A small fake of the Web Audio graph: enough to see what starts and stops.
// ---------------------------------------------------------------------------
const started = [];
class Node {
  connect(n) {
    return n;
  }
  disconnect() {}
}
class Param {
  constructor(v = 0) {
    this.value = v;
  }
  setValueAtTime(v) {
    this.value = v;
  }
}
class FakeContext {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = new Node();
    this.listener = { positionX: new Param(), positionY: new Param(), positionZ: new Param(), forwardX: new Param(), forwardY: new Param(), forwardZ: new Param(), upX: new Param(), upY: new Param(), upZ: new Param() };
  }
  createGain() {
    return Object.assign(new Node(), { gain: new Param(1) });
  }
  createPanner() {
    return Object.assign(new Node(), { positionX: new Param(), positionY: new Param(), positionZ: new Param() });
  }
  createBufferSource() {
    const s = Object.assign(new Node(), {
      loop: false,
      stopped: false,
      start() {
        started.push(s);
      },
      stop() {
        s.stopped = true;
      },
      finish() {
        s.onended?.();
      },
    });
    return s;
  }
  async decodeAudioData(buf) {
    return { id: new TextDecoder().decode(buf) };
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}
globalThis.AudioContext = FakeContext;
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};

const { SoundEngine, SOUND_FLAG } = await import("../client/src/audio/sounds.js");
const { ParcelMedia, mediaKind, MEDIA_CMD } = await import("../client/src/audio/media.js");

const S1 = "11111111-1111-1111-1111-111111111111";
const S2 = "22222222-2222-2222-2222-222222222222";
const OBJ = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const region = { handle: 1n, originX: 0, originY: 0 };
const tick = () => new Promise((r) => setTimeout(r, 0));

function engine() {
  started.length = 0;
  const fetched = [];
  const e = new SoundEngine({
    fetchSound: async (id) => (fetched.push(id), new TextEncoder().encode(id)),
    locate: () => ({ x: 1, y: 2, z: 3 }),
    regionOffset: (r) => ({ x: r.originX, y: r.originY }),
  });
  e.fetched = fetched;
  return e;
}

test("a looped sound starts once and is not restarted by repeated updates", async () => {
  const e = engine();
  e.setAttached(region, OBJ, { soundId: S1, gain: 0.5, flags: SOUND_FLAG.LOOP }, { isNew: true });
  await tick();
  assert.equal(started.length, 1);
  assert.equal(started[0].loop, true);
  e.setAttached(region, OBJ, { soundId: S1, gain: 0.25, flags: SOUND_FLAG.LOOP });
  e.setAttached(region, OBJ, { soundId: S1, gain: 0.25, flags: SOUND_FLAG.LOOP }, { explicit: true });
  await tick();
  assert.equal(started.length, 1, "same loop: only the gain changes");
  assert.equal(e.attached.get(`1:${OBJ}`).gain, 0.25);
  e.setAttached(region, OBJ, { soundId: null });
  assert.equal(started[0].stopped, true, "no sound in the update stops it");
  assert.equal(e.attached.size, 0);
});

test("a one-shot plays when it arrives but not when an object first appears with it", async () => {
  const e = engine();
  e.setAttached(region, OBJ, { soundId: S1, flags: 0 }, { isNew: true });
  await tick();
  assert.equal(started.length, 0, "an old llPlaySound on a newly seen object stays quiet");
  e.setAttached(region, OBJ, { soundId: S2, flags: 0 });
  await tick();
  assert.equal(started.length, 1);
  started[0].finish();
  e.setAttached(region, OBJ, { soundId: S2, flags: 0 });
  await tick();
  assert.equal(started.length, 1, "the same one-shot in a later update doesn't repeat");
  e.setAttached(region, OBJ, { soundId: S2, flags: 0 }, { explicit: true });
  await tick();
  assert.equal(started.length, 2, "an AttachedSound message always plays");
});

test("STOP stops, QUEUE waits for the current sound", async () => {
  const e = engine();
  e.setAttached(region, OBJ, { soundId: S1, flags: SOUND_FLAG.LOOP }, { explicit: true });
  await tick();
  e.setAttached(region, OBJ, { soundId: S2, flags: SOUND_FLAG.QUEUE }, { explicit: true });
  await tick();
  assert.equal(started.length, 1, "queued behind the loop");
  assert.equal(started[0].loop, false, "the loop finishes its pass");
  started[0].finish();
  await tick();
  assert.equal(started.length, 2);
  assert.equal(e.fetched.at(-1), S2);
  e.setAttached(region, OBJ, { soundId: S2, flags: SOUND_FLAG.STOP }, { explicit: true });
  assert.equal(started[1].stopped, true);
});

test("triggered sounds play at their region position, and far ones are skipped", async () => {
  const e = engine();
  e.update({ position: { x: 0, y: 0, z: 0, clone: () => ({ copy() { return { applyQuaternion: () => ({ x: 0, y: 0, z: 1 }) }; } }) }, up: {}, quaternion: {}, getWorldDirection: () => ({ x: 1, y: 0, z: 0 }) });
  e.trigger({ originX: 256, originY: 0 }, [10, 10, 0], S1, 1);
  await tick();
  assert.equal(started.length, 0, "266 m away");
  e.trigger({ originX: 0, originY: 0 }, [10, 10, 0], S1, 1);
  await tick();
  assert.equal(started.length, 1);
  assert.equal(e.oneShots.size, 1);
  started[0].finish();
  assert.equal(e.oneShots.size, 0);
});

test("media kinds from MIME type and extension", () => {
  assert.equal(mediaKind("http://x/a.mp4", ""), "video");
  assert.equal(mediaKind("http://x/stream", "audio/mpeg"), "audio");
  assert.equal(mediaKind("http://x/page", "text/html"), "web");
  assert.equal(mediaKind("http://x/a.mp3", "none/none"), "audio");
  assert.equal(mediaKind("https://www.youtube.com/watch?v=x", "text/html"), "web");
});

function fakeMediaEnv() {
  const els = [];
  const mk = (tag) => {
    const listeners = {};
    const el = {
      tag,
      src: "",
      paused: true,
      currentTime: 0,
      addEventListener: (ev, fn) => (listeners[ev] = fn),
      play() {
        el.paused = false;
        queueMicrotask(() => listeners.playing?.());
        return Promise.resolve();
      },
      pause() {
        el.paused = true;
        listeners.pause?.();
      },
      removeAttribute(a) {
        if (a === "src") el.src = "";
      },
      getAttribute: (a) => (a === "src" ? el.src || null : null),
      load() {},
      fire: (ev) => listeners[ev]?.(),
    };
    els.push(el);
    return el;
  };
  globalThis.Audio = function () {
    return mk("audio");
  };
  globalThis.document = { createElement: mk };
  return els;
}

test("parcel music and video follow the parcel and llParcelMediaCommandList", async () => {
  const els = fakeMediaEnv();
  const textures = [];
  const m = new ParcelMedia({ streamUrl: (u, o) => (o.cors ? `/api/stream?url=${u}` : u), setMediaTexture: (id, v) => textures.push([id, !!v]) });
  m.setParcel({ localId: 1, musicUrl: "http://radio.example/stream", mediaUrl: "http://v.example/a.mp4", mediaId: S1 });
  await tick();
  const [music, video] = els;
  assert.equal(music.src, "http://radio.example/stream");
  assert.equal(video.tag, "video");
  assert.equal(video.src, "/api/stream?url=http://v.example/a.mp4", "video goes through the relay for CORS");
  assert.deepEqual(textures.at(-1), [S1, true], "video on the media texture");
  // same parcel again: nothing restarts
  m.setParcel({ localId: 1, musicUrl: "http://radio.example/stream", mediaUrl: "http://v.example/a.mp4", mediaId: S1 });
  assert.equal(els.length, 2);
  m.command(1 << MEDIA_CMD.PAUSE, MEDIA_CMD.PAUSE, 0);
  assert.equal(video.paused, true);
  m.command((1 << MEDIA_CMD.PLAY) | (1 << MEDIA_CMD.TIME), MEDIA_CMD.PLAY, 12);
  assert.equal(video.paused, false);
  assert.equal(video.currentTime, 12);
  // a parcel without music or media stops both
  m.setParcel({ localId: 2, musicUrl: "", mediaUrl: "" });
  assert.equal(music.src, "");
  assert.deepEqual(textures.at(-1), [S1, false]);
});

test("land audio plays straight from the browser; only video goes through the relay", async () => {
  const { CapsClient } = await import("../client/src/net/caps.js");
  const caps = new CapsClient(null); // no location: no cap socket
  caps.token = "tok";
  // on an https page too: the browser upgrades http:// audio itself, the relay never carries it
  const saved = globalThis.location;
  globalThis.location = { protocol: "https:", host: "viewer.example" };
  try {
    assert.equal(caps.mediaUrl("http://radio.example:8000/stream", { cors: false }), "http://radio.example:8000/stream");
    assert.equal(caps.mediaUrl("https://radio.example/stream"), "https://radio.example/stream");
    assert.match(caps.mediaUrl("http://v.example/a.mp4", { cors: true }), /^\/api\/stream\?/);
  } finally {
    globalThis.location = saved;
  }
});

test("music the browser didn't autoplay counts as off, and Start plays it without reloading", async () => {
  const els = fakeMediaEnv();
  const m = new ParcelMedia({ streamUrl: (u) => u, setMediaTexture: () => {} });
  let blocked = true;
  const realMk = globalThis.Audio;
  globalThis.Audio = function () {
    const el = realMk();
    const play = el.play;
    el.play = () => (blocked ? Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" })) : play());
    return el;
  };
  m.setMusicUrl("https://radio.example/stream");
  await tick();
  assert.equal(m.state().music.playing, false);
  assert.match(m.state().music.error, /autoplay/);
  assert.equal(m.musicOn(), false, "the Start button must start it, not stop it");
  blocked = false;
  m.playMusic(); // the click on Start
  await tick();
  assert.equal(els.length, 1, "same element");
  assert.equal(els[0].src, "https://radio.example/stream");
  assert.equal(m.state().music.playing, true);
  assert.equal(m.musicOn(), true);
  m.pauseMusic(); // Stop
  assert.equal(m.musicOn(), false);
  assert.equal(els[0].src, "", "a stopped stream stops downloading");
});

test("an audio stream that fails says why and stays audio", async () => {
  const { audioError } = await import("../client/src/audio/media.js");
  assert.match(audioError("http://radio.example/stream", "https:"), /HTTPS/);
  assert.equal(audioError("https://radio.example/stream", "https:"), "The stream could not be played");
  const els = fakeMediaEnv();
  const m = new ParcelMedia({ streamUrl: (u) => u, setMediaTexture: () => {} });
  m.setMusicUrl("http://radio.example/stream");
  els[0].fire("error");
  assert.equal(m.state().music.playing, false);
  assert.ok(m.state().music.error);
  m.setMedia({ url: "http://radio.example/song.mp3", id: S1, type: "audio/mpeg", loop: false });
  els.at(-1).fire("error");
  assert.equal(m.state().media.kind, "audio", "an audio item doesn't turn into a link");
  assert.ok(m.state().media.error);
});

test("media that can't be played becomes a link", async () => {
  const els = fakeMediaEnv();
  const m = new ParcelMedia({ streamUrl: (u) => u, setMediaTexture: () => {} });
  m.setMedia({ url: "https://example.com/watch", id: S1, type: "", loop: false });
  els[0].fire("error");
  assert.equal(m.state().media.kind, "web");
  assert.ok(m.state().media.error);
});

// ---------------------------------------------------------------------------
// Relay stream proxy
// ---------------------------------------------------------------------------
const { proxyStream } = await import("../server/stream.js");

async function callProxy(target, fetchFn, headers = {}) {
  const server = http.createServer((req, res) => proxyStream(req, res, new URL(req.url, "http://x"), "tok", { fetchFn }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stream?url=${encodeURIComponent(target)}`, { headers });
    return { status: res.status, type: res.headers.get("content-type"), cors: res.headers.get("access-control-allow-origin"), body: await res.text() };
  } finally {
    server.close();
  }
}

const upstream = (status, headers, body = "") => new Response(status >= 300 && status < 400 ? null : body, { status, headers });

test("the stream proxy pipes media with CORS and passes Range on", async () => {
  let seen;
  const r = await callProxy("http://93.184.216.34/stream.mp3", async (u, init) => ((seen = init.headers), upstream(206, { "content-type": "audio/mpeg" }, "abc")), { Range: "bytes=0-2" });
  assert.equal(r.status, 206);
  assert.equal(r.body, "abc");
  assert.equal(r.cors, "*");
  assert.equal(seen.Range, "bytes=0-2");
});

test("the stream proxy refuses private hosts, redirects to them, and pages", async () => {
  assert.equal((await callProxy("http://127.0.0.1/x", async () => upstream(200, {}, "x"))).status, 403);
  const hop = await callProxy("http://93.184.216.34/x", async () => upstream(302, { location: "http://10.0.0.1/secret" }));
  assert.equal(hop.status, 403);
  const page = await callProxy("http://93.184.216.34/x", async () => upstream(200, { "content-type": "text/html" }, "<script>"));
  assert.equal(page.status, 415);
});
