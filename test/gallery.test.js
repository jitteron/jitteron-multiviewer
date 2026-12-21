// Pictures and videos of the 3D view (gallery/): what the files are called,
// telling ours from others, a recorded WebM's length, and where a picture goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaName, kindOf, isMedia, mimeOf, takenAt, clock, recorderType, webmWithDuration, withDuration } from "../client/src/gallery/media.js";
import { Capture } from "../client/src/gallery/capture.js";

const D = new Date(2026, 11, 21, 14, 3, 5);

test("files are named after what they are and when they were made", () => {
  assert.equal(mediaName("picture", "jpg", D), "Snapshot 2026-12-21 14.03.05.jpg");
  assert.equal(mediaName("video", "webm", D), "Video 2026-12-21 14.03.05.webm");
  assert.equal(mediaName("picture", "png", D, 3), "Snapshot 2026-12-21 14.03.05 (3).png");
  assert.equal(takenAt("Snapshot 2026-12-21 14.03.05 (3).png"), D.getTime());
  assert.equal(takenAt("Nearby chat.txt"), null);
});

test("only our pictures and videos are media", () => {
  assert.equal(kindOf("Snapshot 2026-12-21 14.03.05.jpg"), "picture");
  assert.equal(kindOf("Snapshot 2026-12-21 14.03.05.PNG"), "picture");
  assert.equal(kindOf("Video 2026-12-21 14.03.05.webm"), "video");
  assert.equal(kindOf("Video 2026-12-21 14.03.05.mp4"), "video");
  assert.equal(kindOf("Nearby chat.txt"), null);
  assert.equal(kindOf("holiday.jpg"), null); // not named as ours
  assert.equal(kindOf("Snapshot 2026-12-21 14.03.05.webm"), null); // a picture is not a video
  assert.equal(kindOf("Video 2026-12-21 14.03.05.exe"), null);
  assert.ok(!isMedia("Jane Resident.txt"));
  assert.equal(mimeOf("Snapshot x.jpg"), "image/jpeg");
  assert.equal(mimeOf("Video x.webm"), "video/webm");
});

test("the recording clock", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(7900), "0:07");
  assert.equal(clock(754000), "12:34");
  assert.equal(clock(3723000), "1:02:03");
});

test("the recorder's container is the first this browser can write", () => {
  assert.equal(recorderType(undefined), null);
  assert.deepEqual(recorderType({ isTypeSupported: (t) => t === "video/webm" || t === "video/mp4" }), { mime: "video/webm", ext: "webm" });
  assert.deepEqual(recorderType({ isTypeSupported: (t) => t === "video/mp4" }), { mime: "video/mp4", ext: "mp4" });
  assert.equal(recorderType({ isTypeSupported: () => false }), null);
});

// a WebM as a MediaRecorder starts one: EBML header, a Segment of unknown (or known) size, Info without a length, a Cluster
function webm({ knownSegment = false, duration = false, scale = 1_000_000 } = {}) {
  const ebml = [0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x81, 0x77]; // DocType "w"
  const scaleBytes = [(scale >> 16) & 0xff, (scale >> 8) & 0xff, scale & 0xff];
  const infoBody = [0x2a, 0xd7, 0xb1, 0x83, ...scaleBytes, 0x4d, 0x80, 0x82, 0x4a, 0x4d]; // TimecodeScale, MuxingApp "JM"
  if (duration) infoBody.push(0x44, 0x89, 0x84, 0x45, 0x7a, 0x00, 0x00); // 4000 as a float32
  const info = [0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody];
  const cluster = [0x1f, 0x43, 0xb6, 0x75, 0x83, 1, 2, 3];
  const body = [...info, ...cluster];
  const segSize = knownSegment ? [0x40, body.length] : [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
  return new Uint8Array([...ebml, 0x18, 0x53, 0x80, 0x67, ...segSize, ...body]);
}
/** The Duration a WebM says, in ms, read as a player would: null when it says none. */
function durationOf(b) {
  for (let i = 0; i + 11 <= b.length; i++) {
    if (b[i] === 0x44 && b[i + 1] === 0x89 && b[i + 2] === 0x88) return new DataView(b.buffer, b.byteOffset + i + 3, 8).getFloat64(0);
  }
  return null;
}

test("a recorded WebM is given its length", () => {
  const file = webm();
  assert.equal(durationOf(file), null);
  const fixed = webmWithDuration(file, 12345);
  assert.ok(fixed);
  const out = new Uint8Array([...fixed.bytes, ...file.subarray(fixed.upTo)]);
  assert.equal(out.length, file.length + 11);
  assert.equal(durationOf(out), 12345); // ticks of 1 ms
  // Info is 11 bytes longer and still followed by the Cluster
  const infoAt = out.indexOf(0x15, 9);
  assert.equal(out[infoAt + 4] & 0x7f, (file[file.indexOf(0x15, 9) + 4] & 0x7f) + 11);
  assert.deepEqual([...out.subarray(out.length - 8)], [0x1f, 0x43, 0xb6, 0x75, 0x83, 1, 2, 3]);
  // the Segment's unknown size stays as it was
  assert.deepEqual([...out.subarray(13, 21)], [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
});

test("the length is in the file's own ticks, and a known Segment size grows with it", () => {
  const file = webm({ knownSegment: true, scale: 500_000 });
  const fixed = webmWithDuration(file, 1000);
  const out = new Uint8Array([...fixed.bytes, ...file.subarray(fixed.upTo)]);
  assert.equal(durationOf(out), 2000);
  assert.equal(out[14], file[14] + 11);
  assert.equal(9 + 4 + 2 + out[14], out.length); // the Segment ends where the file does
});

test("a file that says its length, or isn't a WebM, is left alone", async () => {
  assert.equal(webmWithDuration(webm({ duration: true }), 5000), null);
  assert.equal(webmWithDuration(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), 5000), null);
  assert.equal(webmWithDuration(new Uint8Array(0), 5000), null);
  assert.equal(webmWithDuration(webm().subarray(0, 30), 5000), null); // Info cut short
  const mp4 = new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: "video/mp4" });
  assert.equal(await withDuration(mp4, 5000), mp4);
  const fixed = await withDuration(new Blob([webm()], { type: "video/webm" }), 3000);
  assert.equal(fixed.type, "video/webm");
  assert.equal(durationOf(new Uint8Array(await fixed.arrayBuffer())), 3000);
});

// ---- taking a picture -------------------------------------------------------------------------
function setup({ world = true } = {}) {
  const writes = [];
  const saved = [];
  const store = { ready: async () => true, writeMedia: async (account, file, blob) => writes.push({ account, file, blob }), describe: () => "memory" };
  const asked = [];
  const session = { account: { username: "Erl: Test" }, label: "Erl" };
  const graphics = {
    world: world ? {} : null,
    session: world ? session : null,
    canvas: world ? {} : null,
    photo: async (opts) => (asked.push(opts), new Blob(["x"], { type: opts.type })),
  };
  const settings = {};
  const capture = new Capture({ graphics, logger: { store: async () => store }, settings, onSaved: (x) => saved.push(x) });
  return { capture, writes, saved, asked, settings, store };
}

test("a picture goes to the account's folder with the chat logs", async () => {
  const { capture, writes, saved, asked, settings } = setup();
  assert.equal(settings.gallery.format, "jpeg");
  const where = await capture.picture();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].account, "Erl_ Test"); // the chat logs' folder for the account
  assert.match(writes[0].file, /^Snapshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.jpg$/);
  assert.equal(kindOf(writes[0].file), "picture");
  assert.equal(asked[0].type, "image/jpeg");
  assert.match(where, /memory/);
  assert.deepEqual({ kind: saved[0].kind, stored: saved[0].stored, file: saved[0].file }, { kind: "picture", stored: true, file: writes[0].file });
});

test("pictures can be PNG, and two in one second get their own names", async () => {
  const { capture, writes, asked } = setup();
  capture.update({ format: "png" });
  await capture.picture();
  await capture.picture();
  await capture.picture();
  assert.equal(asked[0].type, "image/png");
  assert.ok(writes.every((w) => w.file.endsWith(".png")));
  assert.equal(new Set(writes.map((w) => w.file)).size, 3);
});

test("no picture or video without the 3D view", async () => {
  const { capture, writes } = setup({ world: false });
  await assert.rejects(capture.picture(), /3D graphics/);
  assert.throws(() => capture.start(), /3D graphics/);
  assert.equal(await capture.stop(), null);
  assert.equal(writes.length, 0);
  assert.equal(capture.recording, false);
});
