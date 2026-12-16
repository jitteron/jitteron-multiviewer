// AI chat: Grok taking part in nearby chat, and answering IMs (im.js), as one of the viewer's accounts.
//
// A port of AIChat's engine (aichat/server/engine.js) with the same behaviour: reply modes
// (smart / mention / always), trigger and stop words, follow-up window, cooldown, listen
// distance, object filter, a rolling buffer sent word for word, and memory: lines that leave
// the buffer are folded into a summary in batches, so the start of the transcript stays the
// same from call to call and xAI's prompt cache keeps hitting.
//
// Where AIChat hears through an attachment and keeps everything in Postgres, this hears the
// account's own local chat and keeps each account's chat in the viewer's storage. The AI
// speaks as the avatar. Lines you type yourself as that avatar are kept like AIChat's
// "say as the AI" lines.
import { completeWithUsage, listModels, usableKey, maskKey } from "./llm.js";
import { normalizeEffort } from "./grok.js";
import { buildReplyMessages, buildSummaryMessages, cleanReply } from "./prompts.js";
import { usageRow, usageReport, cleanPrices } from "./usage.js";
import { AiIm, IM_DEFAULTS, IM_RESPOND_TO } from "./im.js";

export const DEFAULT_BASE_URL = "https://api.x.ai/v1";
export const DEFAULT_MODEL = "grok-4.6";
export const DEFAULT_EFFORT = "low";
/** Default memory limit in lines for a chat without one (0 = no limit). */
export const DEFAULT_MEMORY_LINES = 200;
export const REPLY_DEBOUNCE_MS = 1500;
const MAX_LINE_CHARS = 1024;
const SUMMARY_RETRY_MS = 60_000;
const MAX_USAGE_ROWS = 20_000;
const ECHO_MS = 15_000;

export const RESPOND_MODES = ["smart", "mention", "always"];
export const RESPOND_TO = ["everyone", "owner"];

/** A new account's chat: off until switched on, then the AI decides when to speak. */
export const CHAT_DEFAULTS = {
  enabled: false,
  botName: "",
  persona: "",
  respondMode: "smart",
  respondTo: "everyone",
  respondNames: [],
  triggerWords: [],
  stopWords: [],
  stopped: false,
  followUpSeconds: 90,
  cooldownSeconds: 4,
  maxReplyChars: 500,
  listenDistance: 20,
  includeObjects: false,
  objectInclude: [],
  objectIgnore: [],
  bufferSize: 60,
  memoryEnabled: true,
  memoryMaxLines: DEFAULT_MEMORY_LINES,
  memory: "",
  memoryLines: 0,
  memoryThroughId: 0,
  memoryUpdatedAt: null,
  apiKey: "",
  model: "",
  reasoningEffort: "",
  webSearch: false,
  lastReplyAt: 0,
  lastActivityAt: 0,
  // IMs (im.js): off until switched on, separately from nearby chat
  ...IM_DEFAULTS,
};

export const AI_DEFAULTS = {
  apiKey: "",
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  reasoningEffort: DEFAULT_EFFORT,
  summaryModel: "", // blank = the default model
  globalContext: "",
  prices: { models: {} },
};

class Emitter {
  constructor() {
    this.l = new Map();
  }
  on(ev, fn) {
    if (!this.l.has(ev)) this.l.set(ev, new Set());
    this.l.get(ev).add(fn);
    return () => this.l.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    for (const fn of this.l.get(ev) || []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(`listener ${ev}`, e);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanText(value, max) {
  return String(value ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
}

export function parseWords(value, max = 20) {
  const list = Array.isArray(value) ? value : String(value || "").split(/[,\n]/);
  return [...new Set(list.map((w) => String(w || "").trim().toLowerCase()).filter(Boolean))].map((w) => w.slice(0, 40)).slice(0, max);
}

function stripSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

/** Pick the editable settings out of a patch from the UI. Unknown keys are ignored. */
export function normalizeChatPatch(body = {}) {
  const patch = {};
  if (body.enabled !== undefined) patch.enabled = body.enabled === true;
  if (body.botName !== undefined) patch.botName = cleanText(body.botName, 40);
  if (body.persona !== undefined) patch.persona = cleanText(body.persona, 8000);
  if (body.respondMode !== undefined && RESPOND_MODES.includes(body.respondMode)) patch.respondMode = body.respondMode;
  if (body.respondTo !== undefined && RESPOND_TO.includes(body.respondTo)) patch.respondTo = body.respondTo;
  if (body.respondNames !== undefined) patch.respondNames = parseWords(body.respondNames, 50).map((w) => w.slice(0, 64));
  if (body.triggerWords !== undefined) patch.triggerWords = parseWords(body.triggerWords);
  if (body.stopWords !== undefined) patch.stopWords = parseWords(body.stopWords);
  if (body.followUpSeconds !== undefined) patch.followUpSeconds = clampInt(body.followUpSeconds, 0, 3600, 90);
  if (body.cooldownSeconds !== undefined) patch.cooldownSeconds = clampInt(body.cooldownSeconds, 0, 600, 4);
  if (body.maxReplyChars !== undefined) patch.maxReplyChars = clampInt(body.maxReplyChars, 50, 1000, 500);
  if (body.listenDistance !== undefined) patch.listenDistance = clampInt(body.listenDistance, 1, 100, 20);
  if (body.includeObjects !== undefined) patch.includeObjects = body.includeObjects === true;
  if (body.objectInclude !== undefined) patch.objectInclude = parseWords(body.objectInclude, 50);
  if (body.objectIgnore !== undefined) patch.objectIgnore = parseWords(body.objectIgnore, 50);
  if (body.bufferSize !== undefined) patch.bufferSize = clampInt(body.bufferSize, 10, 1000, 60);
  if (body.memoryEnabled !== undefined) patch.memoryEnabled = body.memoryEnabled === true;
  // 0 = unlimited.
  if (body.memoryMaxLines !== undefined) patch.memoryMaxLines = clampInt(body.memoryMaxLines, 0, 5000, DEFAULT_MEMORY_LINES);
  if (body.memory !== undefined) patch.memory = cleanText(body.memory, 20000);
  if (body.model !== undefined) patch.model = cleanText(body.model, 80);
  if (body.reasoningEffort !== undefined) patch.reasoningEffort = normalizeEffort(body.reasoningEffort);
  if (body.webSearch !== undefined) patch.webSearch = body.webSearch === true;
  if (body.imEnabled !== undefined) patch.imEnabled = body.imEnabled === true;
  if (body.imRespondTo !== undefined && IM_RESPOND_TO.includes(body.imRespondTo)) patch.imRespondTo = body.imRespondTo;
  if (body.imNames !== undefined) patch.imNames = parseWords(body.imNames, 50).map((w) => w.slice(0, 64));
  if (body.imHistory !== undefined) patch.imHistory = clampInt(body.imHistory, 10, 200, 40);
  if (body.imMemoryMaxLines !== undefined) patch.imMemoryMaxLines = clampInt(body.imMemoryMaxLines, 0, 1000, 60);
  if (body.imHandoffMinutes !== undefined) patch.imHandoffMinutes = clampInt(body.imHandoffMinutes, 0, 1440, 10);
  if (body.imMaxPerHour !== undefined) patch.imMaxPerHour = clampInt(body.imMaxPerHour, 1, 600, 30);
  if (body.imTypingWpm !== undefined) patch.imTypingWpm = clampInt(body.imTypingWpm, 0, 200, 40);
  return patch;
}

/** Validate a patch to the shared AI settings (default key, model, global context, prices). */
export function normalizeAiPatch(body = {}) {
  const patch = {};
  if (body.clearApiKey === true) patch.apiKey = "";
  else if (typeof body.apiKey === "string" && body.apiKey.trim()) patch.apiKey = body.apiKey.trim().slice(0, 400);
  if (body.baseUrl !== undefined) {
    const url = stripSlash(String(body.baseUrl).slice(0, 300));
    if (url && !/^https?:\/\/[^\s]+$/i.test(url)) throw new Error("Base URL must start with http(s)://");
    patch.baseUrl = url || DEFAULT_BASE_URL;
  }
  if (body.model !== undefined) patch.model = cleanText(body.model, 80) || DEFAULT_MODEL;
  if (body.reasoningEffort !== undefined) patch.reasoningEffort = normalizeEffort(body.reasoningEffort);
  if (body.summaryModel !== undefined) patch.summaryModel = cleanText(body.summaryModel, 80);
  if (body.globalContext !== undefined) patch.globalContext = cleanText(body.globalContext, 8000);
  if (body.prices !== undefined) patch.prices = cleanPrices(body.prices);
  return patch;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function saysAny(words, text) {
  const hay = String(text || "").toLowerCase();
  return words.some((word) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(word)}($|[^\\p{L}\\p{N}])`, "u").test(hay));
}

function memoryMaxLines(chat) {
  const n = Number(chat?.memoryMaxLines);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : DEFAULT_MEMORY_LINES;
}

/**
 * Keep memory within the chat's line limit. The writer puts the most important lines first,
 * so lines past the limit are the least important ones.
 */
export function limitMemoryLines(text, maxLines) {
  const lines = String(text || "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim());
  if (!maxLines || lines.length <= maxLines) return lines.join("\n");
  return lines.slice(0, maxLines).join("\n");
}

/** Lines that fall out of the window are removed (and summarized) this many at a time. */
export function compactBatch(chat) {
  return Math.max(5, Math.ceil(chat.bufferSize * 0.2));
}

/** Cut text to what one chat message carries (1023 bytes of UTF-8). */
function fitChat(text, max = 1023) {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= max) return text;
  let out = text;
  while (enc.encode(out).length > max - 1) out = out.slice(0, -1);
  return `${out.trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// One account's chat
// ---------------------------------------------------------------------------
export class AiChat extends Emitter {
  /**
   * @param service  the AiService
   * @param session  { id, label, agent, online, account, system(text), host? }
   */
  constructor(service, session) {
    super();
    this.service = service;
    this.session = session;
    this.id = session.id;
    this.chat = { ...CHAT_DEFAULTS, imIndex: {}, imOff: {} };
    this.messages = []; // { id, kind: chat | ai | web, speakerKey, speakerName, isAgent, text, region, distance, createdAt }
    this.nextId = 1;
    this.loaded = false;
    this.lastError = "";
    // In-memory state, as AIChat keeps per chat
    this.timer = null;
    this.running = false;
    this.rerun = false;
    this.request = null;
    this.engaged = new Map(); // speaker key -> ms until which their lines count as talking to the AI
    this.stoppedAt = 0; // ms of the last stop word; replies started before it are dropped
    this.compacting = false;
    this.summaryFailedAt = 0;
    this.echoes = []; // { text, until }: lines we said ourselves, so their echo is not stored twice
    this.saveTimer = null;
    this.offAgent = null;
    this.im = new AiIm(this); // private IMs, one conversation and memory per person
  }

  get key() {
    return `chat:${this.id}`;
  }

  /** The avatar's name: what others see in chat. */
  get avatarName() {
    return this.session.agent?.fullName || this.session.account?.username || "";
  }

  /** The AI's name: set in Behaviour, else the avatar's first name. */
  get botName() {
    return this.chat.botName || String(this.avatarName).split(/[\s.]+/)[0] || "AI";
  }

  async load() {
    const data = await this.service.store.get(this.key).catch(() => null);
    if (data) {
      this.chat = { ...CHAT_DEFAULTS, ...(data.chat || {}) };
      this.chat.imIndex = { ...(this.chat.imIndex || {}) };
      this.chat.imOff = { ...(this.chat.imOff || {}) };
      this.messages = Array.isArray(data.messages) ? data.messages : [];
      this.nextId = Number(data.nextId) || (this.messages.at(-1)?.id || 0) + 1;
    }
    this.loaded = true;
    this.emit("change", "all");
  }

  save(now = false) {
    clearTimeout(this.saveTimer);
    const write = () => {
      this.saveTimer = null;
      this.service.store.set(this.key, { chat: this.chat, messages: this.messages, nextId: this.nextId }).catch((e) => console.warn("[ai] saving chat failed", e));
    };
    if (now) write();
    else this.saveTimer = setTimeout(write, 500);
  }

  /** Listen to this account's agent (called on every login). */
  attach(agent) {
    this.offAgent?.();
    this.im.cancelAll();
    const offs = [agent.on("chat", (m) => this.onChat(agent, m)), agent.on("im", (im) => this.im.onIm(agent, im))];
    this.offAgent = () => offs.forEach((off) => off?.());
  }

  update(body) {
    const patch = normalizeChatPatch(body);
    if (patch.memory !== undefined) patch.memoryUpdatedAt = Date.now();
    const wasOn = this.chat.enabled;
    const imWasOn = this.chat.imEnabled;
    Object.assign(this.chat, patch);
    if (wasOn && !this.chat.enabled) this.cancel();
    if (imWasOn && !this.chat.imEnabled) this.im.cancelAll();
    this.save();
    this.emit("change", "settings");
    return this.chat;
  }

  /** Own key for this chat: saved with the chat in this viewer's storage only. */
  setKey(apiKey) {
    this.chat.apiKey = String(apiKey || "").trim().slice(0, 400);
    this.save();
    this.emit("change", "settings");
  }

  keyInfo() {
    const own = usableKey(this.chat.apiKey);
    return { own: Boolean(own), hint: maskKey(own) };
  }

  // -------------------------------------------------------------------------
  // Hearing
  // -------------------------------------------------------------------------
  /** A ChatFromSimulator line from this account's agent. */
  onChat(agent, m) {
    if (!this.chat.enabled) return;
    if (m.sourceType === 0 || !m.text) return; // system
    if (![0, 1, 2, 6].includes(m.chatType)) return; // whisper, say, shout, region say; not owner say
    if (m.sourceId === agent.agentId) {
      // Our own avatar: the AI's lines and the composer's are stored when sent.
      const now = Date.now();
      this.echoes = this.echoes.filter((e) => e.until > now);
      const i = this.echoes.findIndex((e) => e.text === m.text);
      if (i >= 0) return void this.echoes.splice(i, 1);
      // Typed in the viewer as this avatar: kept like AIChat's "say as the AI" lines.
      this.store([{ kind: "web", speakerKey: agent.agentId, speakerName: this.botName, isAgent: true, text: m.text, region: m.region?.name || "" }]);
      this.compactSoon();
      return;
    }
    let distance = null;
    if (m.position && m.region && m.region === agent.region && agent.position) {
      const [x, y, z] = agent.position, [px, py, pz] = m.position;
      distance = Math.round(Math.hypot(px - x, py - y, pz - z) * 10) / 10;
    }
    this.heard([{ key: m.sourceId, name: m.from, agent: m.sourceType === 1, text: m.text, dist: distance, region: m.region?.name || "" }]);
  }

  /** Lines heard farther than the listen distance are shown greyed and ignored by the AI. */
  inRange(row) {
    if (row.kind !== "chat" || row.distance == null) return true;
    return Number(row.distance) <= Number(this.chat.listenDistance ?? 20);
  }

  /**
   * Whether chat from an object is kept: objects must be on, the name must contain one of the
   * include words (an empty list allows every object) and none of the ignore substrings.
   * Ignore wins over include.
   */
  objectHeard(name) {
    const chat = this.chat;
    if (!chat.includeObjects) return false;
    const lower = String(name || "").toLowerCase();
    const include = chat.objectInclude || [];
    const ignore = chat.objectIgnore || [];
    if (ignore.some((word) => lower.includes(word))) return false;
    return !include.length || include.some((word) => lower.includes(word));
  }

  /** Store lines heard in world and decide whether the AI should answer. */
  heard(rawLines) {
    const lines = rawLines
      .map((l) => ({
        kind: "chat",
        speakerKey: String(l.key || "").toLowerCase(),
        speakerName: String(l.name || "").trim().slice(0, 80),
        isAgent: l.agent !== false,
        text: String(l.text ?? "").trim(),
        region: l.region || "",
        distance: l.dist == null || !Number.isFinite(Number(l.dist)) ? null : Math.round(Number(l.dist) * 10) / 10,
      }))
      .filter((l) => l.text)
      .filter((l) => l.isAgent || this.objectHeard(l.speakerName));
    const stored = this.store(lines);
    const decision = this.evaluate(stored);
    if (decision) this.scheduleReply({ smart: decision.smart });
    this.compactSoon();
    return stored;
  }

  store(lines) {
    if (!lines.length) return [];
    const now = Date.now();
    const rows = lines.map((l) => ({ ...l, text: String(l.text).slice(0, MAX_LINE_CHARS), id: this.nextId++, createdAt: now }));
    this.messages.push(...rows);
    this.chat.lastActivityAt = now;
    this.save();
    this.emit("lines", rows);
    this.emit("change", "lines");
    return rows;
  }

  triggerWords() {
    const first = String(this.botName || "").trim().split(/\s+/)[0];
    return [...new Set([first, ...(this.chat.triggerWords || [])].map((w) => String(w || "").toLowerCase()).filter(Boolean))];
  }

  mentions(text) {
    return saysAny(this.triggerWords(), text);
  }

  saysStop(text) {
    return saysAny((this.chat.stopWords || []).map((w) => String(w || "").toLowerCase()).filter(Boolean), text);
  }

  setStopped(stopped) {
    if (this.chat.stopped === stopped) return;
    this.chat.stopped = stopped;
    this.save();
    this.emit("change", "settings");
  }

  /** A stop word ends the conversation: forget follow-ups and drop any reply on its way. */
  stopConversation() {
    this.setStopped(true);
    this.engaged.clear();
    this.stoppedAt = Date.now();
    this.request = null;
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** "Only me": the viewer's own accounts, and the names listed with it. */
  isOwner(line) {
    if (this.service.isOwnAccount?.(line.speakerKey)) return true;
    const name = line.speakerName.toLowerCase();
    return (this.chat.respondNames || []).some((n) => n === name || `${n} resident` === name || name.split(" ")[0] === n);
  }

  /**
   * Decide what a fresh batch of heard lines asks for.
   * Returns null (stay quiet), or { smart } where smart=true lets the model choose to skip.
   */
  evaluate(lines) {
    const chat = this.chat;
    const now = Date.now();
    const eligible = lines.filter((l) => l.kind === "chat" && this.inRange(l) && (chat.respondTo !== "owner" || this.isOwner(l)));
    if (!eligible.length) return null;

    let addressed = false;
    for (const line of eligible) {
      // A stop word wins over a trigger word in the same line ("bye Jitter").
      if (this.saysStop(line.text)) {
        this.stopConversation();
        addressed = false;
        continue;
      }
      const named = this.mentions(line.text);
      if (named) this.setStopped(false);
      const engagedUntil = this.engaged.get(line.speakerKey) || 0;
      if (named || engagedUntil > now) {
        addressed = true;
        if (chat.followUpSeconds > 0) this.engaged.set(line.speakerKey, now + chat.followUpSeconds * 1000);
      }
    }

    // Stopped: stay quiet until a trigger word starts the conversation again.
    if (chat.stopped) return null;
    if (chat.respondMode === "always") return { smart: false };
    if (addressed) return { smart: false };
    if (chat.respondMode === "smart") return { smart: true };
    return null;
  }

  /**
   * The rolling window. Old lines are only removed in batches (see compact), so taking every
   * stored line — up to bufferSize + one batch — keeps the start of the transcript the same
   * from call to call until the next batch goes, and the prompt cache keeps hitting.
   */
  buffer() {
    return this.messages.slice(-(this.chat.bufferSize + compactBatch(this.chat)));
  }

  // -------------------------------------------------------------------------
  // Replying
  // -------------------------------------------------------------------------
  scheduleReply(request, { immediate = false } = {}) {
    const a = this.request;
    // A forced (non-smart) request wins over a smart one.
    this.request = a ? { smart: a.smart && request.smart } : request;
    if (this.running) {
      this.rerun = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.runReply(), immediate ? 0 : this.service.debounceMs);
  }

  /** "AI reply": answer the conversation now. */
  replyNow() {
    this.scheduleReply({ smart: false }, { immediate: true });
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = null;
    this.request = null;
    this.engaged.clear();
  }

  fail(err, what) {
    this.lastError = `${what}: ${err.message || err}`;
    console.warn(`[ai] ${this.lastError}`);
    this.emit("change", "status");
  }

  async runReply() {
    this.timer = null;
    const request = this.request;
    this.request = null;
    if (!request) return;
    this.running = true;
    const startedAt = Date.now();
    try {
      const chat = this.chat;
      const agent = this.session.agent;
      if (!chat.enabled || !this.session.online || !agent) return;
      const ai = this.service.aiFor(chat);
      if (!ai.apiKey) {
        this.lastError = "No xAI key: add one under AI key, or a default key in the shared AI settings.";
        this.emit("change", "status");
        return;
      }

      // Respect the cooldown by sleeping the remainder rather than dropping the request.
      const sinceLast = chat.lastReplyAt ? Date.now() - chat.lastReplyAt : Infinity;
      const waitMs = chat.cooldownSeconds * 1000 - sinceLast;
      if (waitMs > 0) {
        this.request = this.request ? { smart: this.request.smart && request.smart } : request;
        this.timer = setTimeout(() => this.runReply(), waitMs);
        return;
      }

      // Lines from beyond the listen distance are not heard by the AI.
      const rows = this.buffer().filter((r) => this.inRange(r));
      if (!rows.length) return;
      // Nothing new since our own last line: nothing to answer.
      if (rows[rows.length - 1].kind === "ai" && request.smart) return;

      const webSearch = chat.webSearch === true;
      const messages = buildReplyMessages({ ...chat, botName: this.botName }, rows, {
        smart: request.smart,
        avatarName: this.avatarName,
        webSearch,
        globalContext: this.service.defaults().globalContext,
      });
      const purpose = request.smart ? "smart" : "reply";
      this.emit("thinking", true);
      let result;
      try {
        result = await completeWithUsage({ messages, ai, webSearch, cacheKey: this.id, fetch: this.service.fetch, timeoutMs: this.service.timeoutMs });
      } catch (err) {
        this.record({ purpose, outcome: "error", model: ai.model, own: ai.own, webSearch, ms: Date.now() - startedAt });
        throw err;
      }
      const text = cleanReply(result.text, { ...chat, botName: this.botName });
      // A stop word came in while the model was thinking.
      const dropped = Boolean(text) && this.stoppedAt > startedAt;
      this.record({ purpose, outcome: !text ? "quiet" : dropped ? "dropped" : "spoke", model: result.model, effort: result.effort, own: ai.own, webSearch, usage: result.usage, ms: result.ms });
      this.lastError = "";
      if (!text || dropped || !chat.enabled) return;
      this.say(text, "ai");

      // Whoever spoke last stays engaged for follow-ups.
      const lastHeard = [...rows].reverse().find((r) => r.kind === "chat");
      if (lastHeard && chat.followUpSeconds > 0) this.engaged.set(lastHeard.speakerKey, Date.now() + chat.followUpSeconds * 1000);
    } catch (err) {
      this.fail(err, "Reply failed");
    } finally {
      this.running = false;
      this.emit("thinking", false);
      if (this.rerun) {
        this.rerun = false;
        if (this.request && !this.timer) this.timer = setTimeout(() => this.runReply(), this.service.debounceMs);
      }
    }
  }

  /**
   * Say a line in local chat as the avatar and keep it: kind "ai" for the AI's replies,
   * "web" for lines typed in the AI chat window (as AIChat's "say as the AI").
   */
  say(text, kind = "web") {
    const agent = this.session.agent;
    const line = fitChat(String(text).trim());
    if (!line) return null;
    const [row] = this.store([{ kind, speakerKey: agent?.agentId || "", speakerName: this.botName, isAgent: false, text: line, region: agent?.region?.name || "" }]);
    if (kind === "ai") this.chat.lastReplyAt = Date.now();
    let delivered = false;
    if (agent && this.session.online) {
      this.echoes.push({ text: line, until: Date.now() + ECHO_MS });
      agent.say(line, 0, 1);
      delivered = true;
    }
    this.save();
    this.compactSoon();
    return { message: row, delivered };
  }

  // -------------------------------------------------------------------------
  // Memory
  // -------------------------------------------------------------------------
  compactSoon() {
    setTimeout(() => this.compact().catch((err) => this.fail(err, "Compacting failed")), 0);
  }

  record(r) {
    this.service.record(usageRow({ chatId: this.id, chatName: this.session.label, ...r }));
  }

  /** Fold rows into memory. Only rows newer than memoryThroughId are summarized. */
  async foldIntoMemory(rows, ai) {
    const chat = this.chat;
    const fresh = rows.filter((r) => r.id > Number(chat.memoryThroughId || 0) && this.inRange(r));
    const throughId = rows.length ? rows[rows.length - 1].id : Number(chat.memoryThroughId || 0);
    if (!fresh.length) return { memory: chat.memory, throughId, folded: 0 };
    const maxLines = memoryMaxLines(chat);
    const messages = buildSummaryMessages({ ...chat, botName: this.botName }, fresh, { maxLines, globalContext: this.service.defaults().globalContext });
    const startedAt = Date.now();
    let result;
    try {
      result = await completeWithUsage({
        messages,
        ai,
        model: ai.summaryModel,
        temperature: 0.3,
        // Room for the whole memory: about 30 tokens a line, more when unlimited.
        maxTokens: maxLines > 0 ? Math.min(8000, Math.max(900, maxLines * 30)) : 8000,
        cacheKey: `${this.id}:memory`,
        fetch: this.service.fetch,
        timeoutMs: this.service.timeoutMs,
      });
    } catch (err) {
      this.record({ purpose: "summary", outcome: "error", model: ai.summaryModel, own: ai.own, ms: Date.now() - startedAt });
      throw err;
    }
    const memory = limitMemoryLines(result.text, maxLines);
    this.record({ purpose: "summary", outcome: memory ? "saved" : "quiet", model: result.model, effort: result.effort, own: ai.own, usage: result.usage, ms: result.ms });
    if (!memory) throw new Error("empty summary");
    return { memory, throughId, folded: fresh.length };
  }

  applyMemory(result) {
    const chat = this.chat;
    chat.memory = result.memory;
    chat.memoryLines = (chat.memoryLines || 0) + result.folded;
    chat.memoryThroughId = Math.max(Number(chat.memoryThroughId || 0), result.throughId);
    chat.memoryUpdatedAt = Date.now();
  }

  dropThrough(maxId) {
    this.messages = this.messages.filter((m) => m.id > maxId);
  }

  /**
   * Keep the stored rolling window at bufferSize. Lines that fall out are summarized into
   * the chat's memory in batches (so the model is not called per line).
   */
  async compact() {
    if (this.compacting) return;
    this.compacting = true;
    try {
      const chat = this.chat;
      const count = this.messages.length;
      const overflow = count - chat.bufferSize;
      if (overflow <= 0) return;

      const backingOff = Date.now() - this.summaryFailedAt < SUMMARY_RETRY_MS;
      const ai = this.service.aiFor(chat);
      const summarize = chat.memoryEnabled && Boolean(ai.apiKey) && !backingOff;
      // While a failed summary backs off, keep the lines for the retry (up to twice the window).
      if (chat.memoryEnabled && backingOff && count <= chat.bufferSize * 2) return;
      // Wait for a batch to build up, with or without memory: removing lines one by one would
      // move the start of the transcript on every line and miss the prompt cache.
      if (overflow < compactBatch(chat)) return;

      const oldest = this.messages.slice(0, overflow);
      const maxId = oldest[oldest.length - 1].id;

      if (summarize) {
        try {
          const result = await this.foldIntoMemory(oldest, ai);
          this.applyMemory(result);
          this.dropThrough(maxId);
          this.save();
          this.emit("change", "memory");
          return;
        } catch (err) {
          this.summaryFailedAt = Date.now();
          this.fail(err, "Memory summary failed");
          // Keep the lines for a later try, but never let the buffer grow past twice the window.
          if (this.messages.length <= chat.bufferSize * 2) return;
        }
      }
      this.dropThrough(maxId);
      this.save();
      this.emit("change", "lines");
    } finally {
      this.compacting = false;
    }
  }

  /** "Update memory now": fold everything in the buffer into memory, keeping the buffer. */
  async summarizeNow() {
    const ai = this.service.aiFor(this.chat);
    if (!ai.apiKey) throw new Error("No xAI key: add one under AI key, or a default key in the shared AI settings.");
    const result = await this.foldIntoMemory(this.buffer(), ai);
    this.applyMemory(result);
    this.save();
    this.emit("change", "memory");
    return this.chat;
  }

  /** Clear buffer: the lines go, the memory stays. */
  clearBuffer() {
    this.messages = [];
    this.cancel();
    this.save(true);
    this.emit("change", "all");
  }

  /** Start over: settings, buffer, memory and every IM conversation back to new (the key and the on/off switches stay). */
  reset() {
    const { apiKey, enabled, imEnabled, imOff } = this.chat;
    this.im.forgetAll(Object.keys(this.chat.imIndex || {}));
    this.chat = { ...CHAT_DEFAULTS, apiKey, enabled, imEnabled, imIndex: {}, imOff: { ...(imOff || {}) } };
    this.messages = [];
    this.cancel();
    this.save(true);
    this.emit("change", "all");
  }

  status() {
    const ai = this.service.aiFor(this.chat);
    return {
      enabled: this.chat.enabled,
      imEnabled: this.chat.imEnabled,
      online: this.session.online,
      stopped: this.chat.stopped,
      thinking: this.running,
      imThinking: this.im.thinking > 0,
      keySet: Boolean(ai.apiKey),
      own: ai.own,
      model: ai.model,
      effort: ai.reasoningEffort,
      error: this.lastError,
    };
  }
}

// ---------------------------------------------------------------------------
// All accounts' chats, the shared settings and the usage log
// ---------------------------------------------------------------------------
export class AiService extends Emitter {
  /**
   * @param settings      the viewer's settings object; the shared AI settings live in settings.ai
   * @param saveSettings  persists them
   * @param store         { get, set, delete } (store.js)
   * @param fetch         (url, init) => Response, for xAI
   * @param isOwnAccount  (agentId) => true for the viewer's own accounts
   */
  constructor({ settings, saveSettings = () => {}, store, fetch, isOwnAccount, debounceMs = REPLY_DEBOUNCE_MS, timeoutMs, imTiming }) {
    super();
    this.imTiming = imTiming; // tests: { coalesceMs, thinkMs: [min, max], lineMs: [min, max] }
    this.settings = settings;
    this.saveSettings = saveSettings;
    this.store = store;
    this.fetch = fetch;
    this.isOwnAccount = isOwnAccount;
    this.debounceMs = debounceMs;
    this.timeoutMs = timeoutMs;
    this.chats = new Map();
    this.usage = [];
    this.usageLoaded = this.store
      .get("usage")
      .then((rows) => {
        if (Array.isArray(rows)) this.usage = rows.concat(this.usage);
      })
      .catch(() => {});
    this.usageTimer = null;
    settings.ai = { ...AI_DEFAULTS, ...(settings.ai || {}) };
  }

  /** The shared settings in force. */
  defaults() {
    const s = this.settings.ai;
    const model = s.model || DEFAULT_MODEL;
    return {
      apiKey: usableKey(s.apiKey),
      baseUrl: stripSlash(s.baseUrl) || DEFAULT_BASE_URL,
      model,
      reasoningEffort: normalizeEffort(s.reasoningEffort) || DEFAULT_EFFORT,
      summaryModel: s.summaryModel || model,
      globalContext: String(s.globalContext || "").trim(),
      prices: s.prices || { models: {} },
    };
  }

  publicDefaults() {
    const d = this.defaults();
    return { ...d, apiKey: undefined, keySet: Boolean(d.apiKey), keyHint: maskKey(d.apiKey), savedSummaryModel: this.settings.ai.summaryModel || "" };
  }

  updateDefaults(body) {
    Object.assign(this.settings.ai, normalizeAiPatch(body));
    this.saveSettings();
    this.emit("change", "defaults");
    for (const c of this.chats.values()) c.emit("change", "settings");
  }

  /**
   * Provider settings for one chat's calls, as AIChat's aiFor(): the chat's own key when it has
   * one, else the default key. The chat's model and effort apply either way here: in AIChat
   * they unlock with an own key because the admin pays for the shared one, and in this viewer
   * both keys are yours.
   */
  aiFor(chat) {
    const d = this.defaults();
    const own = usableKey(chat.apiKey);
    const model = String(chat.model || "").trim() || d.model;
    return {
      own: Boolean(own),
      apiKey: own || d.apiKey,
      baseUrl: d.baseUrl,
      model,
      reasoningEffort: chat.reasoningEffort || d.reasoningEffort,
      summaryModel: String(chat.model || "").trim() || d.summaryModel,
    };
  }

  /** The chat of one account, loaded from storage the first time. */
  chatFor(session) {
    let c = this.chats.get(session.id);
    if (!c) {
      c = new AiChat(this, session);
      this.chats.set(session.id, c);
      c.ready = c.load();
    }
    c.session = session;
    return c;
  }

  /** An account was removed from the viewer: forget its chat. */
  async forget(id) {
    const c = this.chats.get(id);
    if (c) {
      c.cancel();
      c.offAgent?.();
      clearTimeout(c.saveTimer);
      await c.im.forgetAll(Object.keys(c.chat.imIndex || {}));
    } else {
      // never opened this run: its IM conversations are listed in the stored chat
      const data = await this.store.get(`chat:${id}`).catch(() => null);
      for (const pid of Object.keys(data?.chat?.imIndex || {})) await this.store.delete(`im:${id}:${pid}`).catch(() => {});
    }
    this.chats.delete(id);
    await this.store.delete(`chat:${id}`).catch(() => {});
  }

  record(row) {
    this.usage.push(row);
    if (this.usage.length > MAX_USAGE_ROWS) this.usage.splice(0, this.usage.length - MAX_USAGE_ROWS);
    clearTimeout(this.usageTimer);
    this.usageTimer = setTimeout(() => this.store.set("usage", this.usage).catch(() => {}), 1000);
    this.emit("usage", row);
  }

  report({ hours = 24, chatId = "" } = {}) {
    return usageReport(this.usage, { hours, chatId, prices: this.defaults().prices });
  }

  clearUsage() {
    this.usage = [];
    this.store.set("usage", []).catch(() => {});
    this.emit("usage", null);
  }

  /** Models the key offers, for the model pickers. */
  async models(apiKey) {
    const d = this.defaults();
    return listModels({ apiKey: usableKey(apiKey) || d.apiKey, baseUrl: d.baseUrl, fetch: this.fetch });
  }
}
