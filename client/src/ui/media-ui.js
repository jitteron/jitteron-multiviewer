// Sound and land media for a session: wires the agent's sound and parcel
// events to the sound engine and the parcel media player, and drives the
// "Sound & Media" panel.
import * as THREE from "three/webgpu";
import { SoundEngine } from "../audio/sounds.js";
import { ParcelMedia } from "../audio/media.js";
import { handleToGrid } from "../world/region.js";

const $ = (id) => document.getElementById(id);

// autoPlayMedia off: playing a parcel's media loads it from a host the parcel
// owner picked, which tells them your address; it waits for Play unless turned on.
export const AUDIO_DEFAULTS = { soundVolume: 0.8, musicVolume: 0.5, mediaVolume: 0.7, audioMuted: false, autoPlayMedia: false };

export function setupAudio({ agent, world, settings, saveSettings }) {
  for (const [k, v] of Object.entries(AUDIO_DEFAULTS)) settings[k] ??= v;
  let capsReady;
  const capsPromise = new Promise((r) => (capsReady = r));
  const v3 = new THREE.Vector3();

  const sounds = new SoundEngine({
    fetchSound: async (id) => {
      await capsPromise;
      return world.assets.soundAsset(id);
    },
    // attached sounds play from wherever the object is drawn (attachments move with their avatar)
    locate: (region, objectId) => {
      const localId = region.byUuid.get(objectId);
      if (localId === undefined) return null;
      const e = world.objects.get(world.key(region, localId));
      if (!e) return null;
      // a HUD's sounds (button clicks) play where you are, not at its screen position
      if (world.isHud(e)) return { x: world.camera.position.x, y: world.camera.position.y, z: world.camera.position.z };
      e.group.getWorldPosition(v3);
      return { x: v3.x, y: v3.y, z: v3.z };
    },
    regionOffset: (region) => {
      const main = agent.region;
      return main ? { x: region.originX - main.originX, y: region.originY - main.originY } : { x: 0, y: 0 };
    },
  });
  sounds.setVolume(settings.soundVolume, settings.audioMuted);

  const media = new ParcelMedia({
    streamUrl: (url, opts) => agent.caps.mediaUrl(url, opts),
    setMediaTexture: (id, video) => world.setMediaTexture(id, video),
    onChange: (s) => render(s),
  });
  // music never starts by itself: main.js turns this on for the account the ♫ Music toggle is on for
  media.autoPlayMusic = false;
  media.autoPlayMedia = settings.autoPlayMedia;
  media.setVolumes({ music: settings.musicVolume, media: settings.mediaVolume, muted: settings.audioMuted });

  // ---- agent events ----
  const offs = [
    agent.on("caps", (r) => r === agent.region && r.caps?.ViewerAsset && capsReady()),
    agent.on("object-sound", (region, obj, isNew) => sounds.setAttached(region, obj.fullId, obj.sound || {}, { isNew })),
    agent.on("sound-attached", (s) => sounds.setAttached(s.region, s.objectId, s, { explicit: true })),
    agent.on("sound-gain", (s) => sounds.setGain(s.region, s.objectId, s.gain)),
    agent.on("sound-preload", (id) => sounds.preload(id)),
    agent.on("sound-trigger", (s) => {
      // the region may be one we have no circuit to: place it by its handle
      const g = handleToGrid(s.handle);
      sounds.trigger({ originX: g.x, originY: g.y }, s.position, s.soundId, s.gain);
    }),
    agent.on("object-removed", (r, o) => o.fullId && sounds.objectRemoved(r, o.fullId)),
    agent.on("region-removed", (r) => sounds.regionRemoved(r)),
    agent.on("parcel", (p) => media.setParcel(p)),
    agent.on("parcel-media", (p) => media.setMedia({ url: p.mediaUrl, id: p.mediaId, type: p.mediaType, loop: p.mediaLoop, desc: p.mediaDesc })),
    agent.on("parcel-media-command", (c) => media.command(c.flags, c.command, c.time)),
    agent.on("teleport", (t) => {
      // the desktop viewer stops parcel media when you leave; the new parcel starts its own
      if (t.state === "start") media.clear();
      else if (t.state === "failed") agent.requestAgentParcel();
    }),
  ];
  if (agent.region?.caps?.ViewerAsset) capsReady();

  // ---- panel ----
  const pct = (v) => `${Math.round(v * 100)}%`;
  const bindVolume = (id, key, apply) => {
    const el = $(id);
    el.value = String(Math.round(settings[key] * 100));
    $(`${id}-val`).textContent = pct(settings[key]);
    el.oninput = () => {
      settings[key] = Number(el.value) / 100;
      $(`${id}-val`).textContent = pct(settings[key]);
      apply();
      saveSettings();
    };
  };
  const applyMedia = () => media.setVolumes({ music: settings.musicVolume, media: settings.mediaVolume, muted: settings.audioMuted });
  bindVolume("sound-vol", "soundVolume", () => sounds.setVolume(settings.soundVolume, settings.audioMuted));
  bindVolume("music-vol", "musicVolume", applyMedia);
  bindVolume("media-vol", "mediaVolume", applyMedia);
  const setMuted = (muted) => {
    settings.audioMuted = muted;
    $("audio-mute").checked = muted;
    sounds.setVolume(settings.soundVolume, settings.audioMuted);
    applyMedia();
    saveSettings();
    render();
  };
  $("audio-mute").checked = settings.audioMuted;
  $("audio-mute").onchange = () => setMuted($("audio-mute").checked);
  // toolbar: mute everything (♫ Music and its dialog are main.js's: music plays for one account, 3D or not)
  $("tb-mute").onclick = () => setMuted(!settings.audioMuted);
  const toggleMusic = () => (media.musicOn() ? media.pauseMusic() : media.playMusic());
  $("media-auto").checked = settings.autoPlayMedia;
  $("media-auto").onchange = () => {
    settings.autoPlayMedia = media.autoPlayMedia = $("media-auto").checked;
    saveSettings();
  };
  $("music-toggle").onclick = toggleMusic;
  $("media-toggle").onclick = () => (media.media.playing ? media.pauseMedia() : media.playMedia());
  $("media-open").onclick = () => media.media.url && window.open(media.media.url, "_blank", "noopener");

  function render(s = media.state()) {
    const m = s.music, v = s.media;
    const on = media.musicOn();
    $("music-url").textContent = m.url ? `${m.url}${m.error ? ` — ${m.error}` : ""}` : "No music on this parcel";
    $("music-toggle").textContent = on ? "Stop" : "Play";
    $("music-toggle").disabled = !m.url;
    $("media-url").textContent = v.url ? `${v.desc ? v.desc + ": " : ""}${v.url}${v.error ? ` — ${v.error}` : ""}` : "No media on this parcel";
    $("media-toggle").textContent = v.playing ? "Pause" : "Play";
    $("media-toggle").disabled = !v.url || v.kind === "web";
    $("media-open").hidden = !v.url || !/^https?:/i.test(v.url);
    $("media-btn").classList.toggle("active", m.playing || v.playing);
    const tbMute = $("tb-mute");
    tbMute.textContent = settings.audioMuted ? "🔇" : "🔊";
    tbMute.setAttribute("aria-pressed", String(!!settings.audioMuted));
    tbMute.classList.toggle("active", !!settings.audioMuted);
    tbMute.title = settings.audioMuted ? "Unmute all sound" : "Mute all sound";
  }
  render();

  return {
    sounds,
    media,
    update: () => sounds.update(world.camera),
    dispose() {
      for (const off of offs) if (typeof off === "function") off();
      sounds.dispose();
      media.clear();
    },
  };
}
