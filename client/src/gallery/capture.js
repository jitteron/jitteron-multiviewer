// Taking pictures and recording videos of the 3D view, and keeping them: each
// goes to the account's folder where the chat logs are (chatlog/store.js),
// whether or not chats are being saved. The gallery window (ui/gallery.js)
// shows them.
import { saveFile } from "../net/platform.js";
import { safeName } from "../chatlog/store.js";
import { mediaName, recorderType, withDuration } from "./media.js";

export const GALLERY_DEFAULTS = {
  format: "jpeg", // pictures: jpeg | png
  fps: 30, // videos
  sound: true, // videos: with the in-world sounds
};

const PICTURE = { jpeg: ["image/jpeg", "jpg"], png: ["image/png", "png"] };

export class Capture {
  /**
   * @param graphics  multi/graphics.js: the 3D view
   * @param logger    chatlog/logger.js: where files are kept
   * @param settings  the app's settings (settings.gallery)
   * @param onChange  () => void: recording started or stopped
   * @param onSaved   ({ account, file, kind, where }) => void
   */
  constructor({ graphics, logger, settings, saveSettings = () => {}, onChange = () => {}, onSaved = () => {} }) {
    this.graphics = graphics;
    this.logger = logger;
    this.settings = settings;
    this.saveSettings = saveSettings;
    this.onChange = onChange;
    this.onSaved = onSaved;
    settings.gallery = { ...GALLERY_DEFAULTS, ...(settings.gallery || {}) };
    this.rec = null; // { recorder, session, started, chunks, type, done }
    this.last = ""; // the last name given, for two in one second
    this.lastN = 1;
  }

  get config() {
    return this.settings.gallery;
  }
  update(patch) {
    Object.assign(this.config, patch);
    this.saveSettings();
  }

  get recording() {
    return !!this.rec;
  }
  /** How long the recording has run, ms. */
  get elapsed() {
    return this.rec ? performance.now() - this.rec.started : 0;
  }
  /** Whether this WebView can record a canvas at all. */
  get canRecord() {
    return !!recorderType() && typeof HTMLCanvasElement !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;
  }

  name(kind, ext) {
    const d = new Date();
    const first = mediaName(kind, ext, d);
    this.lastN = first === this.last ? this.lastN + 1 : 1;
    this.last = first;
    return mediaName(kind, ext, d, this.lastN);
  }

  /** Keep a file: in the store, or as a download when the store can't take it. Resolves to where it went. */
  async keep(session, kind, ext, blob) {
    const account = safeName(session.account?.username || session.label);
    const file = this.name(kind, ext);
    let where;
    try {
      const store = await this.logger.store();
      // a folder picked in the browser may want a click again: this runs from one
      if (!(await store.ready(true))) throw new Error("the browser was not given access to the folder");
      await store.writeMedia(account, file, blob);
      where = `Saved as “${file}” in ${store.describe()}`;
    } catch (e) {
      console.warn("[gallery]", e);
      const told = await saveFile(file, new Uint8Array(await blob.arrayBuffer()), blob.type);
      where = `Could not save it with the chat logs (${e?.message || e}). ${told}`;
      this.onSaved({ account, file, kind, where, stored: false });
      return where;
    }
    this.onSaved({ account, file, kind, where, stored: true });
    return where;
  }

  /** A picture of the 3D view as it is now, at the size it is drawn. */
  async picture() {
    const g = this.graphics;
    if (!g.world || !g.session) throw new Error("Turn 3D graphics on to take a picture");
    const [mime, ext] = PICTURE[this.config.format] || PICTURE.jpeg;
    const blob = await g.photo({ type: mime, quality: 0.92 });
    return this.keep(g.session, "picture", ext, blob);
  }

  /** Start recording the 3D view. */
  start() {
    const g = this.graphics;
    if (this.rec) return;
    if (!g.world || !g.canvas || !g.session) throw new Error("Turn 3D graphics on to record a video");
    const type = recorderType();
    if (!type || !g.canvas.captureStream) throw new Error("This browser can't record the 3D view");
    const stream = g.canvas.captureStream(this.config.fps || 30);
    // the in-world sounds, when there are any to hear (parcel music and media play outside of this)
    let tap = null;
    const sounds = this.config.sound ? g.audio?.sounds : null;
    if (sounds?.ctx && sounds.out) {
      try {
        tap = sounds.ctx.createMediaStreamDestination();
        sounds.out.connect(tap);
        for (const t of tap.stream.getAudioTracks()) stream.addTrack(t);
      } catch (e) {
        console.warn("[gallery] no sound in the video", e);
        tap = null;
      }
    }
    const pixels = g.canvas.width * g.canvas.height;
    const recorder = new MediaRecorder(stream, { mimeType: type.mime, videoBitsPerSecond: Math.round(Math.min(16e6, Math.max(4e6, pixels * 4))) });
    const rec = { recorder, session: g.session, started: performance.now(), chunks: [], type, stream };
    rec.done = new Promise((resolve) => {
      recorder.ondataavailable = (e) => e.data?.size && rec.chunks.push(e.data);
      recorder.onstop = recorder.onerror = () => {
        const ms = performance.now() - rec.started;
        for (const t of stream.getTracks()) t.stop();
        try {
          if (tap) sounds.out.disconnect(tap);
        } catch {}
        resolve(ms);
        // stopped by itself (the view went away): keep what there is
        if (this.rec === rec) this.stop().catch((e) => console.warn("[gallery]", e));
      };
    });
    recorder.start(1000);
    this.rec = rec;
    this.onChange();
  }

  /** Stop recording and keep the video. Resolves to where it went, or null when nothing was recorded. */
  async stop() {
    const rec = this.rec;
    if (!rec) return null;
    this.rec = null;
    this.onChange();
    if (rec.recorder.state !== "inactive") rec.recorder.stop();
    const ms = await rec.done;
    if (!rec.chunks.length) return null;
    const blob = await withDuration(new Blob(rec.chunks, { type: rec.type.mime.split(";")[0] }), ms);
    return this.keep(rec.session, "video", rec.type.ext, blob);
  }
}
