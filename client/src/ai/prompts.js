// Prompts for the AI chat, ported from AIChat (aichat/server/ai/prompts.js) with the same
// rules, order and cache layout. The difference: here the AI speaks as the account's own
// avatar, where AIChat speaks through an attachment worn by someone.

export const SKIP_TOKEN = "[skip]";

const LOCAL_RULES = `You are in Second Life, taking part in nearby (local) chat as an avatar.
Talk like a real person typing in chat: natural, short, in character.
Usually one or two short lines. Never more than four.
No markdown, no bullet lists, no "As an AI" disclaimers, no stage directions.
Each line in the transcript is "Name: text". Lines from you are your own earlier replies.
Several people may be talking at once — answer the person or topic that is meant for you.
Do not start your reply with your own name or a "Name:" prefix.
Never reply with only text in parentheses or brackets, like "(no output)", "(silence)" or "(nods)".
If you have nothing to say, reply with exactly ${SKIP_TOKEN} and nothing else.`;

// Always in the system prompt (so it never changes between calls); the note on the newest
// turn says which case applies this time.
const SMART_RULES = `The newest turn starts with a note in {{ }} from the chat system — not from anyone in chat,
never repeat or mention it. It gives the current time, who has been talking, and one of:
- "you were addressed": someone is talking to you, so answer.
- "your choice": decide whether you should speak now. Speak when someone addresses you,
  asks a question you can usefully answer, or the conversation clearly invites you in.
  Stay quiet when people are talking among themselves, greeting each other, or nothing calls for you.
  If you should stay quiet, reply with exactly ${SKIP_TOKEN} and nothing else.`;

const SEARCH_RULES = `You can search the web. Use it when someone asks about news, current events, prices,
weather, dates or facts you are not sure of; don't search for small talk.
Answer in your own words in one or two short chat lines. No links, sources or citation marks
unless someone asks for a link.`;

const SUMMARY_RULES = `You maintain the long-term memory of a Second Life local chat that an AI character takes part in.
You get the current memory and a block of older chat lines that are about to leave the short-term buffer.
Write the updated memory: merge the new lines in, keep what still matters, drop trivia.
Keep: who the regular people are (names, how they relate, preferences, things they asked to be remembered),
ongoing topics and plans, promises the AI made, notable events with rough dates, the general mood.
Third person, one item per short "- " line. No headings. Put the most important, lasting things first.{limit}
Reply with the updated memory only.`;

/** A line that is only text wrapped in () or [], e.g. "(no output)", "((silence))" or "(nods) [skip]". */
function onlyWrapped(line) {
  let rest = String(line).trim();
  if (!rest) return false;
  for (let prev = ""; rest !== prev; ) {
    prev = rest;
    rest = rest.replace(/\([^()]*\)|\[[^[\]]*\]/g, "").trim();
  }
  return rest === "";
}

export function formatTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function speakerLabel(row) {
  return String(row.speakerName || "").trim() || "Someone";
}

/** Turn buffer rows into chat-completion messages: the AI's lines are assistant turns. */
function transcriptMessages(rows, note = "") {
  const out = [];
  for (const row of rows) {
    const role = row.kind === "ai" ? "assistant" : "user";
    const content = role === "assistant" ? row.text : `${speakerLabel(row)}: ${row.text}`;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${content}`;
    else out.push({ role, content });
  }
  // The completion must answer a user turn.
  if (!out.length || out[out.length - 1].role !== "user") {
    out.push({ role: "user", content: "(no new lines)" });
  }
  // What changes on every call rides on the newest turn only, so everything before it
  // stays byte-identical between calls and is served from the prompt cache.
  if (note) {
    const last = out[out.length - 1];
    last.content = `${note}\n${last.content}`;
  }
  return out;
}

/**
 * Reply prompt, ordered for the prompt cache (xAI caches the longest unchanged prefix):
 * the system prompt holds only what is stable for a chat — character, rules, global context,
 * then memory (changes only when old lines are folded in, which also moves the transcript).
 * The transcript follows; the per-call details (time, who is talking, whether the AI must
 * answer) go in a short note on the newest turn.
 */
export function buildReplyMessages(chat, rows, { smart = false, avatarName = "", webSearch = false, globalContext = "", now = new Date() } = {}) {
  const parts = [];
  const persona = String(chat.persona || "").trim();
  parts.push(
    `## Who you are\nYour name in chat is "${chat.botName}".` +
      (persona ? `\n\n${persona}` : "") +
      (avatarName ? `\n\nYou speak as the avatar ${avatarName}: what you reply is said in local chat by that avatar.` : ""),
  );
  parts.push(`## How to talk here\n${LOCAL_RULES}`);
  parts.push(`## When to speak\n${SMART_RULES}`);
  if (webSearch) parts.push(`## Web search\n${SEARCH_RULES}`);
  // The global context comes after the character and every instruction,
  // so it has the last word and overrides anything set above it.
  const house = String(globalContext || "").trim();
  if (house) {
    parts.push(
      "## Global context (overrides everything above)\n" +
        "These apply in every chat. Where your character and instructions, or anything else above, " +
        "disagree with them, follow these.\n\n" +
        house,
    );
  }
  const memory = String(chat.memory || "").trim();
  if (chat.memoryEnabled && memory) {
    parts.push("## What you remember\nYour memory of earlier conversation here. Use it naturally; don't recap it unless asked.\n\n" + memory);
  }
  const people = [...new Set(rows.filter((r) => r.kind === "chat").map(speakerLabel))].slice(-12);
  const note = `{{ ${formatTime(now)} UTC` + (people.length ? ` · talking recently: ${people.join(", ")}` : "") + ` · ${smart ? "your choice" : "you were addressed"} }}`;
  return [{ role: "system", content: parts.join("\n\n") }, ...transcriptMessages(rows, note)];
}

/** maxLines: most lines the memory may have (0 = no limit). */
export function buildSummaryMessages(chat, rows, { maxLines = 0, globalContext = "" } = {}) {
  const lines = rows
    .map((row) => {
      const who = row.kind === "ai" ? `${chat.botName} (AI)` : speakerLabel(row);
      return `[${formatTime(row.createdAt)}] ${who}: ${row.text}`;
    })
    .join("\n");
  const memory = String(chat.memory || "").trim() || "(empty)";
  const house = String(globalContext || "").trim();
  return [
    {
      role: "system",
      content:
        SUMMARY_RULES.replace("{limit}", maxLines > 0 ? `\nUse at most ${maxLines} lines. When it would be longer, merge related lines and drop the least important ones.` : "") +
        (house ? `\n\nGlobal context:\n${house}` : ""),
    },
    {
      role: "user",
      content: `AI character name: ${chat.botName}\n\nCurrent memory:\n${memory}\n\nOlder lines leaving the buffer:\n${lines}`,
    },
  ];
}

/** Strip things the model sometimes adds despite the rules. */
export function cleanReply(text, chat) {
  // The per-call {{ note }} is never said, should the model echo it.
  let out = String(text || "").replace(/\{\{[^{}]*\}\}/g, "").trim();
  if (!out) return "";
  if (out.toLowerCase().includes(SKIP_TOKEN)) {
    const rest = out.replace(/\[skip\]/gi, "").trim();
    if (!rest) return "";
    out = rest;
  }
  const prefix = `${chat.botName}:`;
  if (out.toLowerCase().startsWith(prefix.toLowerCase())) out = out.slice(prefix.length).trim();
  // Never say a line that is only text wrapped in () or [], like "(no output)": drop such lines,
  // and when nothing else is left, say nothing at all.
  out = out
    .split("\n")
    .filter((line) => !onlyWrapped(line))
    .join("\n")
    .trim();
  if (!out) return "";
  out = out.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "");
  // Web search answers may carry citations: "[[1]](url)", "[1]", or "[text](url)" links.
  out = out
    .replace(/\[\[\d+\]\]\([^)\s]*\)/g, "")
    .replace(/\[(\d+)\](?!\()/g, "")
    .replace(/!?\[([^\]]*)\]\((https?:[^)\s]+)\)/g, (_m, label, url) => label.trim() || url)
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  const max = Math.max(50, Number(chat.maxReplyChars) || 500);
  if (out.length > max) {
    const cut = out.slice(0, max);
    const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), cut.lastIndexOf("\n"));
    out = (stop > max * 0.5 ? cut.slice(0, stop + 1) : cut).trim();
  }
  return out;
}

// ---------------------------------------------------------------------------
// IMs: one private conversation per person, each with its own memory
// (as the Bots' IM agent keeps them: bots/server/src/ai/imGrokAgent.js)
// ---------------------------------------------------------------------------
const IM_RULES = `You are in Second Life, in a private instant-message (IM) conversation with one person, as an avatar.
Write like a real person texting: natural, friendly, in character. Usually one to three short lines;
a little longer only when they ask for something that needs it.
No markdown, no bullet lists, no "As an AI" disclaimers, no stage directions.
Their messages are the user turns, yours the assistant turns. Some of your earlier messages may have been
typed by the person who runs this avatar: treat them as your own and stay consistent with them.
Do not start your reply with your own name or a "Name:" prefix.
Never reply with only text in parentheses or brackets.
If there is nothing to add (they only said "ok", or the conversation has clearly ended), reply with exactly ${SKIP_TOKEN} and nothing else.`;

const IM_SUMMARY_RULES = `You keep the long-term memory an AI character in Second Life has of one person it talks with in private IMs.
You get the current memory about them and older messages that are about to leave the short-term history.
Write the updated memory: merge the new messages in, keep what still matters, drop small talk.
Keep: who they are (name, what they like, what they do, things they told about themselves or asked to be remembered),
how the two of you get along, ongoing topics and plans, promises either of you made, notable events with rough dates.
Third person, one item per short "- " line. No headings. Put the most important, lasting things first.{limit}
Reply with the updated memory only.`;

/** One IM thread as chat-completion turns: theirs as user, the AI's and the owner's as assistant. */
function imTurns(rows, note) {
  const out = [];
  for (const row of rows) {
    const role = row.role === "in" ? "user" : "assistant";
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${row.text}`;
    else out.push({ role, content: row.text });
  }
  if (!out.length || out[out.length - 1].role !== "user") out.push({ role: "user", content: "(no new messages)" });
  const last = out[out.length - 1];
  last.content = `${note}\n${last.content}`;
  return out;
}

/**
 * Reply prompt for one IM partner, in the same cache-friendly order as nearby chat: character,
 * rules, global context, then what the AI remembers about this person; the thread follows, and
 * the per-call note (time, who) rides on the newest turn.
 */
export function buildImMessages(chat, thread, { avatarName = "", webSearch = false, globalContext = "", now = new Date() } = {}) {
  const name = String(thread.name || "").trim() || "Someone";
  const persona = String(chat.persona || "").trim();
  const parts = [
    `## Who you are\nYour name is "${chat.botName}".` +
      (persona ? `\n\n${persona}` : "") +
      (avatarName ? `\n\nYou are the avatar ${avatarName}: what you reply is sent as an IM from that avatar.` : ""),
    `## How to write here\n${IM_RULES}\n\nThe newest message starts with a note in {{ }} from the chat system, not from them: never repeat or mention it.`,
  ];
  if (webSearch) parts.push(`## Web search\n${SEARCH_RULES}`);
  const house = String(globalContext || "").trim();
  if (house) {
    parts.push(
      "## Global context (overrides everything above)\n" +
        "These apply in every chat. Where your character and instructions, or anything else above, " +
        "disagree with them, follow these.\n\n" +
        house,
    );
  }
  const memory = String(thread.memory || "").trim();
  parts.push(`## The person\nYou are talking with ${name}.` + (memory ? `\n\nWhat you remember about ${name} from earlier conversations (use it naturally; don't recap it unless asked):\n${memory}` : ""));
  const note = `{{ ${formatTime(now)} UTC · IM from ${name} }}`;
  return [{ role: "system", content: parts.join("\n\n") }, ...imTurns(thread.rows, note)];
}

/** Fold IM messages that leave the history into what the AI remembers about this person. */
export function buildImSummaryMessages(chat, thread, rows, { maxLines = 0, globalContext = "" } = {}) {
  const name = String(thread.name || "").trim() || "Them";
  const lines = rows.map((row) => `[${formatTime(row.at)}] ${row.role === "in" ? name : `${chat.botName} (AI)`}: ${row.text}`).join("\n");
  const house = String(globalContext || "").trim();
  return [
    {
      role: "system",
      content:
        IM_SUMMARY_RULES.replace("{limit}", maxLines > 0 ? `\nUse at most ${maxLines} lines. When it would be longer, merge related lines and drop the least important ones.` : "") +
        (house ? `\n\nGlobal context:\n${house}` : ""),
    },
    { role: "user", content: `AI character name: ${chat.botName}\nThe person: ${name}\n\nCurrent memory about them:\n${String(thread.memory || "").trim() || "(empty)"}\n\nOlder messages leaving the history:\n${lines}` },
  ];
}
