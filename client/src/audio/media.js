// Land (parcel) media, as the desktop viewer plays it for the parcel you are on:
//  - the parcel's music URL, a streaming audio station (Shoutcast/Icecast, MP3/AAC/Ogg)
//  - the parcel's media URL: video plays on every face textured with the
//    parcel's media texture; audio plays like music; a web page can't be drawn
//    on a prim in a browser, so it is offered as a link instead.
// Scripts control it with llParcelMediaCommandList (ParcelMediaCommandMessage,
// ParcelMediaUpdate).

// PARCEL_MEDIA_COMMAND_* (the Command value, and the bit in Flags)
export const MEDIA_CMD = { STOP: 0, PAUSE: 1, PLAY: 2, LOOP: 3, TEXTURE: 4, URL: 5, TIME: 6, AGENT: 7, UNLOAD: 8, AUTO_ALIGN: 9, TYPE: 10, SIZE: 11, DESC: 12, LOOP_SET: 13 };

const NULL = "00000000-0000-0000-0000-000000000000";
const VIDEO_EXT = /\.(mp4|m4v|webm|ogv|mov|mkv|m3u8)(\?|#|$)/i;
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|pls|m3u)(\?|#|$)/i;

/** What a media URL is: "video", "audio" or "web" (from its MIME type, else its extension). */
export function mediaKind(url, type = "") {
  const t = String(type || "").toLowerCase();
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t && t !== "none/none" && !t.startsWith("text/") && t !== "application/octet-stream") return "web";
  if (VIDEO_EXT.test(url)) return "video";
  if (AUDIO_EXT.test(url)) return "audio";
  if (t.startsWith("text/")) return "web";
  return "video"; // unknown: try it as a video; on error it becomes a link
}

/**
 * Why an audio stream played straight from the browser failed. On an https://
 * page the browser asks for an http:// stream over https://, and most
 * Shoutcast/Icecast stations only answer plain HTTP.
 */
export function audioError(url, pageProtocol = globalThis.location?.protocol) {
  if (pageProtocol === "https:" && /^http:/i.test(url)) return "This stream isn't available over HTTPS, so the browser can't play it on this page";
  return "The stream could not be played";
}

export class ParcelMedia {
  /**
   * @param {object} o
   * @param {(url: string, opts: {cors: boolean}) => string} o.streamUrl  URL the page can play: audio is
   *   requested with cors: false and must come back as the station's own URL; video (cors: true) may go through the relay
   * @param {(textureId: string, video: HTMLVideoElement|null) => void} o.setMediaTexture
   * @param {(state) => void} o.onChange  for the media controls
   */
  constructor({ streamUrl, setMediaTexture, onChange }) {
    this.streamUrl = streamUrl;
    this.setMediaTexture = setMediaTexture;
    this.onChange = onChange || (() => {});
    this.music = { url: "", el: null, playing: false, error: "", wanted: true };
    this.media = { url: "", id: NULL, type: "", kind: "", loop: false, el: null, playing: false, error: "", wanted: true, desc: "" };
    this.musicVolume = 0.6;
    this.mediaVolume = 0.8;
    this.muted = false;
    this.autoPlayMusic = true;
    this.autoPlayMedia = true;
    this.parcelId = null;
  }

  state() {
    const m = this.music, v = this.media;
    return {
      // starting: asked to play, waiting for the station (or for a click, when the browser blocked autoplay: see error)
      music: { url: m.url, playing: m.playing, error: m.error, starting: !!(m.url && m.el && m.wanted && !m.playing && !m.error) },
      media: { url: v.url, kind: v.kind, playing: v.playing, error: v.error, desc: v.desc },
    };
  }

  changed() {
    this.onChange(this.state());
  }

  /** The agent's parcel (ParcelProperties): music and media change only when their URLs do. */
  setParcel(p) {
    this.parcelId = p.localId;
    this.setMusicUrl(p.musicUrl || "");
    this.setMedia({ url: p.mediaUrl || "", id: p.mediaId || NULL, type: p.mediaType || "", loop: !!p.mediaLoop, desc: p.mediaDesc || "" });
  }

  // ---- music --------------------------------------------------------------
  setMusicUrl(url) {
    url = url.trim();
    const m = this.music;
    if (url === m.url) return;
    this.stopMusic();
    m.url = url;
    m.error = "";
    m.wanted = this.autoPlayMusic;
    if (url && m.wanted) this.playMusic();
    else this.changed();
  }

  playMusic() {
    const m = this.music;
    if (!m.url) return;
    m.wanted = true;
    m.error = "";
    if (!m.el) {
      const el = new Audio();
      el.preload = "none";
      el.addEventListener("playing", () => {
        m.playing = true;
        m.error = "";
        this.changed();
      });
      el.addEventListener("pause", () => {
        m.playing = false;
        this.changed();
      });
      el.addEventListener("error", () => {
        if (m.el !== el) return;
        m.playing = false;
        m.error = audioError(m.url);
        this.changed();
      });
      // a stream that drops (station restart) is picked up again
      el.addEventListener("ended", () => m.wanted && m.el === el && setTimeout(() => m.el === el && m.wanted && this.restartMusic(), 3000));
      m.el = el;
    }
    // already loading this stream (e.g. autoplay was blocked): just start it, don't reload
    const src = this.streamUrl(m.url, { cors: false });
    if (m.el.getAttribute("src") !== src) m.el.src = src;
    this.applyVolumes();
    this.start(m.el, m);
    this.changed();
  }

  /** Whether the music is on: playing, or asked to and loading. Off when stopped, failed or blocked. */
  musicOn() {
    const m = this.music;
    return m.playing || (m.wanted && !!m.el && !m.error);
  }

  restartMusic() {
    const url = this.music.url;
    this.stopMusic();
    this.music.url = url;
    this.playMusic();
  }

  pauseMusic() {
    this.music.wanted = false;
    // a live stream can't usefully be paused: stop downloading it
    this.stopMusic(true);
  }

  stopMusic(keepUrl = false) {
    const m = this.music;
    if (m.el) {
      m.el.pause();
      m.el.removeAttribute("src");
      m.el.load();
      m.el = null;
    }
    m.playing = false;
    if (!keepUrl) m.url = "";
    this.changed();
  }

  // ---- media --------------------------------------------------------------
  setMedia({ url, id, type, loop, desc }) {
    url = String(url || "").trim();
    const v = this.media;
    v.loop = loop;
    v.desc = desc;
    if (v.el) v.el.loop = loop;
    if (url === v.url && id === v.id && type === v.type) return this.changed();
    this.stopMedia();
    Object.assign(v, { url, id, type, kind: url ? mediaKind(url, type) : "", error: "", wanted: this.autoPlayMedia });
    if (url && v.wanted && v.kind !== "web") this.playMedia();
    else this.changed();
  }

  playMedia() {
    const v = this.media;
    if (!v.url) return;
    v.wanted = true;
    if (v.kind === "web") return this.changed();
    if (v.el && v.el.src) {
      this.start(v.el, v);
      return;
    }
    const el = document.createElement(v.kind === "video" ? "video" : "audio");
    el.preload = "auto";
    el.loop = v.loop;
    el.playsInline = true;
    if (v.kind === "video") el.crossOrigin = "anonymous"; // video frames go to the GPU: needs CORS (the relay adds it)
    el.addEventListener("playing", () => {
      v.playing = true;
      v.error = "";
      if (v.kind === "video" && v.id && v.id !== NULL) this.setMediaTexture(v.id, el);
      this.changed();
    });
    el.addEventListener("pause", () => {
      v.playing = false;
      this.changed();
    });
    el.addEventListener("ended", () => {
      v.playing = false;
      this.changed();
    });
    el.addEventListener("error", () => {
      if (v.el !== el) return;
      v.playing = false;
      if (v.kind === "audio") {
        // audio plays straight from its host: say why it failed, keep it an audio item
        v.error = audioError(v.url);
        this.changed();
        return;
      }
      // not something a media element can play (a web page, a YouTube link…)
      v.kind = "web";
      v.error = "This media can't be shown in the viewer";
      this.releaseMediaTexture();
      this.changed();
    });
    v.el = el;
    el.src = this.streamUrl(v.url, { cors: v.kind === "video" });
    this.applyVolumes();
    this.start(el, v);
  }

  pauseMedia() {
    const v = this.media;
    v.wanted = false;
    v.el?.pause();
    this.changed();
  }

  stopMedia() {
    const v = this.media;
    this.releaseMediaTexture();
    if (v.el) {
      v.el.pause();
      v.el.removeAttribute("src");
      v.el.load();
      v.el = null;
    }
    v.playing = false;
    this.changed();
  }

  releaseMediaTexture() {
    const v = this.media;
    if (v.id && v.id !== NULL) this.setMediaTexture(v.id, null);
  }

  /** ParcelMediaCommandMessage (llParcelMediaCommandList), as the desktop viewer handles it. */
  command(flags, cmd, time) {
    const bit = (c) => flags & (1 << c);
    const v = this.media;
    if (bit(MEDIA_CMD.STOP) || bit(MEDIA_CMD.PAUSE) || bit(MEDIA_CMD.PLAY) || bit(MEDIA_CMD.LOOP) || bit(MEDIA_CMD.UNLOAD)) {
      if (cmd === MEDIA_CMD.STOP) {
        v.wanted = false;
        if (v.el) {
          v.el.pause();
          v.el.currentTime = 0;
        }
        this.releaseMediaTexture();
        this.changed();
      } else if (cmd === MEDIA_CMD.PAUSE) this.pauseMedia();
      else if (cmd === MEDIA_CMD.PLAY || cmd === MEDIA_CMD.LOOP) {
        v.loop = cmd === MEDIA_CMD.LOOP || v.loop;
        if (v.el) v.el.loop = v.loop;
        this.playMedia();
      } else if (cmd === MEDIA_CMD.UNLOAD) {
        const keep = { ...v };
        this.stopMedia();
        Object.assign(v, { url: keep.url, id: keep.id, type: keep.type, kind: keep.kind, wanted: false });
        this.changed();
      }
    }
    if (bit(MEDIA_CMD.TIME) && v.el && Number.isFinite(time)) {
      try {
        v.el.currentTime = time;
      } catch {}
    }
  }

  // ---- shared -------------------------------------------------------------
  start(el, s) {
    const p = el.play();
    p?.catch((e) => {
      if (e.name === "NotAllowedError") {
        // autoplay blocked until the user clicks: try again on the first gesture
        s.error = "The browser blocked autoplay: click Start (or anywhere) to play";
        const retry = () => {
          removeEventListener("pointerdown", retry, true);
          removeEventListener("keydown", retry, true);
          if (s.wanted && s.el === el) this.start(el, s);
        };
        addEventListener("pointerdown", retry, true);
        addEventListener("keydown", retry, true);
      } else if (e.name !== "AbortError") s.error = e.message || "Could not play";
      this.changed();
    });
  }

  setVolumes({ music = this.musicVolume, media = this.mediaVolume, muted = this.muted } = {}) {
    this.musicVolume = music;
    this.mediaVolume = media;
    this.muted = muted;
    this.applyVolumes();
  }

  applyVolumes() {
    if (this.music.el) {
      this.music.el.volume = this.musicVolume;
      this.music.el.muted = this.muted;
    }
    if (this.media.el) {
      this.media.el.volume = this.mediaVolume;
      this.media.el.muted = this.muted;
    }
  }

  /** Teleported away / logged out. */
  clear() {
    this.stopMusic();
    this.stopMedia();
    this.media.url = "";
    this.media.id = NULL;
    this.parcelId = null;
    this.changed();
  }
}
