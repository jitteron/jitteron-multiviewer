// AI chat in IMs: the AI answers private instant messages as the account's avatar, one
// conversation per person, each with its own history and memory. It behaves like the Bots'
// IM agent (bots/server/src/ai/imGrokAgent.js):
// - it only answers: someone IMs, it replies; it never starts a conversation
// - messages that arrive close together get one answer (COALESCE_MS)
// - it takes a moment to "think", then shows "typing…" before each line for as long as
//   typing it takes at the account's typing speed (imTypingWpm), and sends a long reply
//   as several lines
// - offline (stored) IMs, system messages, group chats and objects are not answered
// - a bounce ("User not online", busy, blocked) stops it IMing that person until they write again
// - the newest messages go to the model word for word; older ones are folded into a short
//   memory about that person, in batches (so the prompt cache keeps hitting)
// Two safety rules the Bots don't need: it never answers the viewer's own accounts (two AIs
// would talk forever), and it sends at most so many replies per person per hour. When you
// write in an IM yourself, it leaves that conversation to you for a while.
// The AI can be switched off for one person (imOff, kept with the settings): it then neither
// reads nor answers their IMs, until switched on again.
import { completeWithUsage } from "./llm.js";
import { buildImMessages, buildImSummaryMessages, cleanReply } from "./prompts.js";

export const IM_RESPOND_TO = ["everyone", "friends", "listed"];

export const IM_DEFAULTS = {
  imEnabled: false,
  imRespondTo: "everyone",
  imNames: [],
  imHistory: 40, // messages per person kept word for word
  imMemoryMaxLines: 60, // memory per person, in lines (0 = no limit)
  imHandoffMinutes: 10, // after you write yourself, the AI stays out of that IM this long
  imMaxPerHour: 30, // replies per person per hour, at most
  imTypingWpm: 40, // typing speed: each line shows "typing…" as long as it takes at this speed (0: a short random time)
  imIndex: {}, // partner id -> { name, lastAt, count, memoryLines }
  imOff: {}, // partner id -> { name, at }: the AI is switched off for this person
};

const COALESCE_MS = 4000;
const THINK_MS = [2500, 7000];
const LINE_MS = [1800, 4500];
const TYPING_MIN_MS = 1200;
const TYPING_MAX_MS = 30_000; // nobody waits longer than this for one line
const BETWEEN_LINES_MS = [400, 1400]; // a breath between lines, not typing
const TYPING_REFRESH_MS = 4000;
const DEDUPE_MS = 4000;
const SUMMARY_RETRY_MS = 60_000;
const MAX_LINE_CHARS = 1000;
const MAX_TEXT = 4000;
const DIALOG_MESSAGE = 0;
const DIALOG_BUSY_AUTO_RESPONSE = 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const between = ([a, b]) => a + Math.floor(Math.random() * (b - a + 1));
const isNullId = (id) => !id || String(id).startsWith("00000000");

/**
 * How long a person typing at `wpm` words per minute (five characters a word)
 * takes to write `line`, varied a little so it doesn't look mechanical;
 * between TYPING_MIN_MS and TYPING_MAX_MS. 0 wpm: the old short random time.
 */
export function typingMs(line, wpm, random = Math.random) {
  if (!(wpm > 0)) return LINE_MS[0] + Math.floor(random() * (LINE_MS[1] - LINE_MS[0] + 1));
  const perChar = 60_000 / (wpm * 5);
  const ms = String(line).length * perChar * (0.85 + random() * 0.35);
  return Math.round(Math.min(TYPING_MAX_MS, Math.max(TYPING_MIN_MS, ms)));
}
const SYSTEM_NAMES = new Set(["second life", "linden lab", "linden robot"]);

/** A grid bounce for an IM we sent: they are offline, busy, or don't take IMs. "" if it isn't one. */
export function deliveryFailureReason(text, dialog = DIALOG_MESSAGE) {
  if (Number(dialog) === DIALOG_BUSY_AUTO_RESPONSE) return "busy";
  const t = String(text || "");
  if (/\buser not online\b/i.test(t) || /\bmessage will be stored\b/i.test(t)) return "offline";
  if (/\bunable to send instant message\b/i.test(t) || /\bdeclined to (accept|receive)\b/i.test(t) || /\bcannot receive (your )?(instant messages|ims?)\b/i.test(t) || /\bhas blocked\b/i.test(t)) return "blocked";
  if (/\bbusy mode\b/i.test(t) || /\bnot to be disturbed\b/i.test(t)) return "busy";
  return "";
}

/** A reply as IM lines: one per paragraph, long ones cut at a word, repeats dropped. */
export function splitReplyLines(text) {
  const lines = [];
  for (const raw of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    let rest = raw.trim();
    while (rest.length > MAX_LINE_CHARS) {
      let cut = rest.lastIndexOf(" ", MAX_LINE_CHARS);
      if (cut < 40) cut = MAX_LINE_CHARS;
      lines.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) lines.push(rest);
  }
  return lines.filter((l, i) => i === 0 || l !== lines[i - 1]);
}

/** Cut to what one IM carries (1023 bytes of UTF-8). */
function fitIm(text, max = 1023) {
  const enc = new TextEncoder();
  let out = text;
  while (enc.encode(out).length > max) out = out.slice(0, -1);
  return out;
}

function limitLines(text, maxLines) {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());
  return (maxLines > 0 ? lines.slice(0, maxLines) : lines).join("\n");
}

/** Messages leave a person's history this many at a time. */
export function imBatch(chat) {
  return Math.max(5, Math.ceil(Number(chat.imHistory || 40) * 0.2));
}

export class AiIm {
  /** @param owner  the account's AiChat (settings in owner.chat, service in owner.service) */
  constructor(owner) {
    this.owner = owner;
    this.threads = new Map(); // partner id -> thread, once loaded
    this.loading = new Map(); // partner id -> Promise<thread>
    this.queues = new Map(); // partner id -> Promise: one thing at a time per person
    this.pending = new Map(); // partner id -> { timer }
    this.humanUntil = new Map(); // partner id -> ms: you are answering them yourself
    this.unreachable = new Map(); // partner id -> reason
    this.lastIncoming = new Map(); // partner id -> { text, at }
    this.sent = new Map(); // partner id -> [ms of each reply in the last hour]
    this.generation = new Map(); // partner id -> n: bumped to drop a reply on its way
    this.typingTo = new Set(); // who the AI is "typing" to right now
    this.replying = new Set(); // whom the AI is writing a reply to (from the call until the last line)
    this.summaryFailedAt = new Map();
    this.thinking = 0;
  }

  get cfg() {
    return this.owner.chat;
  }
  get service() {
    return this.owner.service;
  }
  get session() {
    return this.owner.session;
  }
  key(id) {
    return `im:${this.owner.id}:${id}`;
  }
  timing(name, fallback) {
    return this.service.imTiming?.[name] ?? fallback;
  }

  // -------------------------------------------------------------------------
  // Threads (one per person, in the viewer's storage)
  // -------------------------------------------------------------------------
  async thread(id, name = "") {
    let t = this.threads.get(id);
    if (!t) {
      let p = this.loading.get(id);
      if (!p) {
        p = this.service.store.get(this.key(id)).catch(() => null);
        this.loading.set(id, p);
      }
      const saved = await p;
      this.loading.delete(id);
      t = this.threads.get(id);
      if (!t) {
        t = { id, name: "", rows: [], memory: "", memoryLines: 0, memoryUpdatedAt: null, lastAt: 0, ...(saved || {}) };
        this.threads.set(id, t);
      }
    }
    if (name && !isNullId(name)) t.name = name;
    return t;
  }

  save(t) {
    t.lastAt = t.rows.at(-1)?.at || t.lastAt || Date.now();
    this.service.store.set(this.key(t.id), { id: t.id, name: t.name, rows: t.rows, memory: t.memory, memoryLines: t.memoryLines, memoryUpdatedAt: t.memoryUpdatedAt, lastAt: t.lastAt }).catch((e) => console.warn("[ai] saving IM thread failed", e));
    const index = (this.cfg.imIndex ||= {});
    index[t.id] = { name: t.name, lastAt: t.lastAt, count: t.rows.length, memoryLines: t.memory ? t.memory.split("\n").filter((l) => l.trim()).length : 0 };
    this.owner.save();
    this.owner.emit("change", "im");
  }

  push(t, role, text) {
    const row = { role, text: String(text).slice(0, MAX_TEXT), at: Date.now() };
    t.rows.push(row);
    return row;
  }

  enqueue(id, task) {
    const next = (this.queues.get(id) || Promise.resolve()).then(task).catch((err) => this.owner.fail(err, "IM reply failed"));
    this.queues.set(id, next);
    return next;
  }

  /** People the AI has IMed with, or that it is switched off for, newest first. */
  list() {
    const index = this.cfg.imIndex || {};
    const off = this.cfg.imOff || {};
    const ids = new Set([...Object.keys(index), ...Object.keys(off)]);
    return [...ids]
      .map((id) => ({ id, count: 0, memoryLines: 0, ...(index[id] || { name: off[id]?.name || "", lastAt: 0 }), off: !!off[id], state: this.stateFor(id).state, handedOver: (this.humanUntil.get(id) || 0) > Date.now(), unreachable: this.unreachable.get(id) || "" }))
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  }

  // -------------------------------------------------------------------------
  // On and off, per person
  // -------------------------------------------------------------------------
  isOff(id) {
    return !!this.cfg.imOff?.[String(id || "").toLowerCase()];
  }

  /** Switch the AI off (or back on) for one person. Off drops a reply on its way at once. */
  setOff(id, off, name = "") {
    id = String(id || "").toLowerCase();
    if (isNullId(id)) return;
    const map = { ...(this.cfg.imOff || {}) };
    if (off) {
      map[id] = { name: name || this.cfg.imIndex?.[id]?.name || this.threads.get(id)?.name || "", at: Date.now() };
      this.cancel(id);
    } else {
      delete map[id];
      this.humanUntil.delete(id); // switched on by hand: it answers from now on
    }
    this.cfg.imOff = map;
    this.owner.save(true); // a switch you flipped: kept at once
    this.owner.emit("change", "im");
  }

  /** Switch the AI on for one person, also switching IM answering on for the account if needed. */
  turnOn(id, name = "") {
    if (!this.cfg.imEnabled) this.owner.update({ imEnabled: true });
    this.setOff(id, false, name);
  }

  /** What the AI does in the IM with this person right now, for the viewer's AI button. */
  stateFor(id) {
    id = String(id || "").toLowerCase();
    if (!this.cfg.imEnabled) return { state: "account-off" };
    if (this.isOff(id)) return { state: "off" };
    if (this.typingTo.has(id) || this.pending.has(id) || this.replying.has(id)) return { state: "writing" };
    const until = this.humanUntil.get(id) || 0;
    if (until > Date.now()) return { state: "handed-over", until };
    if (this.unreachable.has(id)) return { state: "unreachable", reason: this.unreachable.get(id) };
    if (!this.answers(this.session.agent || {}, { fromId: id, fromName: this.cfg.imIndex?.[id]?.name || this.threads.get(id)?.name || "" })) return { state: "not-answered" };
    return { state: "on" };
  }

  /** "Take over": you answer this person yourself for the hand-over time (or switch it on again). */
  resume(id) {
    id = String(id || "").toLowerCase();
    this.humanUntil.delete(id);
    this.owner.emit("change", "im");
  }

  // -------------------------------------------------------------------------
  // Hearing
  // -------------------------------------------------------------------------
  /** Whom it answers: never the viewer's own accounts; then everyone, friends, or the listed names. */
  answers(agent, im) {
    if (this.service.isOwnAccount?.(im.fromId)) return false;
    const to = this.cfg.imRespondTo;
    if (to === "friends") return !!agent.friends?.has?.(im.fromId);
    if (to === "listed") {
      // the whole name ("Jane Doe" or "jane.doe"; "jane" for Jane Resident), not just a first name anyone may share
      const norm = (x) => String(x || "").toLowerCase().trim().replace(/[.\s]+/g, " ").replace(/ resident$/, "");
      const name = norm(im.fromName);
      return (this.cfg.imNames || []).some((n) => norm(n) === name);
    }
    return true;
  }

  /** An ImprovedInstantMessage the agent passed on. */
  onIm(agent, im) {
    if (!this.cfg.imEnabled) return;
    const id = String(im.fromId || "").toLowerCase();
    if (this.isOff(id)) return; // switched off for this person: it doesn't read along either
    const text = String(im.text || "").replace(/\u0000/g, "").trim();
    // A bounce for an IM we sent: stop IMing them until they write again.
    const bounce = deliveryFailureReason(text, im.dialog);
    if (bounce && !isNullId(id)) return this.stop(id, bounce);
    if (im.dialog !== DIALOG_MESSAGE || im.offline || im.rlvBlocked || !text) return;
    if (isNullId(id) || SYSTEM_NAMES.has(String(im.fromName || "").toLowerCase())) return;
    if (!this.answers(agent, im)) return;
    const now = Date.now();
    const prev = this.lastIncoming.get(id);
    if (prev && prev.text === text && now - prev.at < DEDUPE_MS) return;
    this.lastIncoming.set(id, { text, at: now });
    this.unreachable.delete(id); // they wrote: they are there
    this.enqueue(id, async () => {
      const t = await this.thread(id, im.fromName);
      this.push(t, "in", text);
      this.save(t);
    });
    this.schedule(id);
  }

  /** You wrote to them yourself in the viewer: the AI keeps it as its own line and steps back. */
  onOwnIm(toId, text) {
    const id = String(toId || "").toLowerCase();
    if (!this.cfg.imEnabled || isNullId(id) || this.isOff(id) || !String(text || "").trim()) return;
    const minutes = Number(this.cfg.imHandoffMinutes) || 0;
    if (minutes > 0) this.humanUntil.set(id, Date.now() + minutes * 60_000);
    this.cancel(id);
    // only people it already talks with get a thread for your lines
    if (!this.cfg.imIndex?.[id] && !this.threads.has(id)) return;
    this.enqueue(id, async () => {
      const t = await this.thread(id);
      this.push(t, "me", text);
      this.save(t);
    });
  }

  /** They can't be reached (offline, busy, blocked): drop what is on its way. */
  stop(id, reason) {
    this.unreachable.set(id, reason);
    this.cancel(id);
    this.owner.emit("change", "im");
  }

  cancel(id) {
    const p = this.pending.get(id);
    if (p) clearTimeout(p.timer);
    this.pending.delete(id);
    this.generation.set(id, (this.generation.get(id) || 0) + 1);
    if (p) this.owner.emit("change", "im");
    if (this.typingTo.has(id)) this.typing(id, false);
  }

  cancelAll() {
    for (const id of [...this.pending.keys(), ...this.typingTo]) this.cancel(id);
  }

  /** Answer once they stop for a moment: a burst of messages gets one reply. */
  schedule(id) {
    const p = this.pending.get(id) || {};
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      this.pending.delete(id);
      this.enqueue(id, () => this.reply(id));
    }, this.timing("coalesceMs", COALESCE_MS));
    this.pending.set(id, p);
    this.owner.emit("change", "im");
  }

  // -------------------------------------------------------------------------
  // Replying
  // -------------------------------------------------------------------------
  canReply(id) {
    const chat = this.cfg;
    if (!chat.imEnabled || !this.session.online || !this.session.agent) return false;
    if (this.isOff(id) || this.unreachable.has(id)) return false;
    if ((this.humanUntil.get(id) || 0) > Date.now()) return false;
    return true;
  }

  async reply(id) {
    if (!this.canReply(id)) return;
    const chat = this.cfg;
    const t = await this.thread(id);
    if (t.rows.at(-1)?.role !== "in") return; // nothing new from them
    const hourAgo = Date.now() - 3_600_000;
    const sent = (this.sent.get(id) || []).filter((at) => at > hourAgo);
    this.sent.set(id, sent);
    if (sent.length >= (Number(chat.imMaxPerHour) || 30)) {
      this.owner.lastError = `IMs: ${t.name || id} got ${sent.length} replies in the last hour; waiting before answering again.`;
      this.owner.emit("change", "status");
      return;
    }
    const ai = this.service.aiFor(chat);
    if (!ai.apiKey) {
      this.owner.lastError = "No xAI key: add one under AI key, or a default key in the shared AI settings.";
      this.owner.emit("change", "status");
      return;
    }
    const gen = this.generation.get(id) || 0;
    const still = () => gen === (this.generation.get(id) || 0) && this.canReply(id);
    const agent = this.session.agent;
    const botName = this.owner.botName;
    const webSearch = chat.webSearch === true;
    const rows = t.rows.slice(-(Number(chat.imHistory || 40) + imBatch(chat)));
    const messages = buildImMessages({ ...chat, botName }, { ...t, rows }, { avatarName: this.owner.avatarName, webSearch, globalContext: this.service.defaults().globalContext });
    this.replying.add(id);
    this.owner.emit("change", "im");
    try {
      await this.write(id, t, { chat, ai, agent, botName, webSearch, messages, still });
    } finally {
      this.replying.delete(id);
      this.owner.emit("change", "im");
    }
  }

  async write(id, t, { chat, ai, agent, botName, webSearch, messages, still }) {
    const startedAt = Date.now();
    this.thinking++;
    this.owner.emit("thinking", true);
    let result;
    try {
      // a person takes a moment before answering; the model call runs meanwhile
      const think = sleep(between(this.timing("thinkMs", THINK_MS)));
      try {
        result = await completeWithUsage({ messages, ai, webSearch, cacheKey: `${this.owner.id}:im:${id}`, fetch: this.service.fetch, timeoutMs: this.service.timeoutMs });
      } catch (err) {
        this.owner.record({ purpose: "im", outcome: "error", model: ai.model, own: ai.own, webSearch, ms: Date.now() - startedAt });
        throw err;
      }
      await think;
    } finally {
      this.thinking--;
      this.owner.emit("thinking", false);
    }
    const text = cleanReply(result.text, { ...chat, botName });
    const dropped = Boolean(text) && !still();
    this.owner.record({ purpose: "im", outcome: !text ? "quiet" : dropped ? "dropped" : "spoke", model: result.model, effort: result.effort, own: ai.own, webSearch, usage: result.usage, ms: result.ms });
    this.owner.lastError = "";
    if (!text || dropped) return;

    let lines = 0;
    try {
      const fixed = this.service.imTiming?.lineMs; // tests: a fixed range
      for (const line of splitReplyLines(text).map((l) => fitIm(l))) {
        if (!still()) break;
        if (lines && !fixed) await sleep(between(BETWEEN_LINES_MS));
        if (!still()) break;
        await this.typed(id, fixed ? between(fixed) : typingMs(line, Number(chat.imTypingWpm ?? IM_DEFAULTS.imTypingWpm)));
        if (!still()) break;
        agent.sendIM(id, line);
        this.session.noteAiIm?.(id, t.name, line);
        this.push(t, "ai", line);
        lines++;
      }
    } finally {
      if (this.typingTo.has(id)) this.typing(id, false);
      if (lines) {
        this.sent.get(id).push(Date.now());
        this.save(t);
        this.compact(t);
      }
    }
  }

  typing(id, on) {
    const was = this.typingTo.has(id);
    if (on) this.typingTo.add(id);
    else this.typingTo.delete(id);
    if (was !== on) this.owner.emit("change", "im");
    try {
      this.session.agent?.typing?.(id, on);
    } catch {}
  }

  /** "typing…" for as long as a person would take to write the line (refreshed, as viewers do). */
  async typed(id, ms) {
    this.typing(id, true);
    const refresh = setInterval(() => this.typingTo.has(id) && this.typing(id, true), TYPING_REFRESH_MS);
    try {
      await sleep(ms);
    } finally {
      clearInterval(refresh);
      this.typing(id, false);
    }
  }

  // -------------------------------------------------------------------------
  // Memory per person
  // -------------------------------------------------------------------------
  async fold(t, rows, ai) {
    const chat = this.cfg;
    const maxLines = Number(chat.imMemoryMaxLines ?? 60);
    const messages = buildImSummaryMessages({ ...chat, botName: this.owner.botName }, t, rows, { maxLines, globalContext: this.service.defaults().globalContext });
    const startedAt = Date.now();
    let result;
    try {
      result = await completeWithUsage({ messages, ai, model: ai.summaryModel, temperature: 0.3, maxTokens: maxLines > 0 ? Math.min(8000, Math.max(600, maxLines * 30)) : 8000, cacheKey: `${this.owner.id}:im:${t.id}:memory`, fetch: this.service.fetch, timeoutMs: this.service.timeoutMs });
    } catch (err) {
      this.owner.record({ purpose: "im-memory", outcome: "error", model: ai.summaryModel, own: ai.own, ms: Date.now() - startedAt });
      throw err;
    }
    const memory = limitLines(result.text, maxLines);
    this.owner.record({ purpose: "im-memory", outcome: memory ? "saved" : "quiet", model: result.model, effort: result.effort, own: ai.own, usage: result.usage, ms: result.ms });
    if (!memory) throw new Error("empty summary");
    t.memory = memory;
    t.memoryLines = (t.memoryLines || 0) + rows.length;
    t.memoryUpdatedAt = Date.now();
  }

  /** Keep each person's history at imHistory: older messages fold into their memory in batches. */
  compact(t) {
    return this.enqueue(t.id, async () => {
      const chat = this.cfg;
      const keep = Number(chat.imHistory || 40);
      const overflow = t.rows.length - keep;
      if (overflow < imBatch(chat)) return;
      const ai = this.service.aiFor(chat);
      const backingOff = Date.now() - (this.summaryFailedAt.get(t.id) || 0) < SUMMARY_RETRY_MS;
      if (ai.apiKey && !backingOff) {
        try {
          await this.fold(t, t.rows.slice(0, overflow), ai);
          t.rows.splice(0, overflow);
          return this.save(t);
        } catch (err) {
          this.summaryFailedAt.set(t.id, Date.now());
          this.owner.fail(err, "IM memory summary failed");
        }
      }
      // no memory written: keep the messages for a later try, up to twice the history
      if (t.rows.length > keep * 2) {
        t.rows.splice(0, t.rows.length - keep);
        this.save(t);
      }
    });
  }

  /** "Update memory now" for one person: fold their whole history in, keeping it. */
  async summarizeNow(id) {
    const ai = this.service.aiFor(this.cfg);
    if (!ai.apiKey) throw new Error("No xAI key: add one under AI key, or a default key in the shared AI settings.");
    return this.enqueue(id, async () => {
      const t = await this.thread(id);
      if (!t.rows.length) return;
      await this.fold(t, t.rows, ai);
      this.save(t);
    });
  }

  /** Edit what the AI remembers about someone. */
  setMemory(id, text) {
    return this.enqueue(id, async () => {
      const t = await this.thread(id);
      t.memory = limitLines(text, 0);
      t.memoryUpdatedAt = Date.now();
      this.save(t);
    });
  }

  /** Forget a person: their messages and memory. */
  async forget(id) {
    this.cancel(id);
    this.threads.delete(id);
    delete this.cfg.imIndex?.[id];
    await this.service.store.delete(this.key(id)).catch(() => {});
    this.owner.save();
    this.owner.emit("change", "im");
  }

  async forgetAll(ids = Object.keys(this.cfg.imIndex || {})) {
    this.cancelAll();
    for (const id of ids) {
      this.threads.delete(id);
      await this.service.store.delete(this.key(id)).catch(() => {});
    }
  }
}
