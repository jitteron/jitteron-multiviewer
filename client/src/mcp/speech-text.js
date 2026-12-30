// Makes text fit to be spoken by a Grok voice (speech.js), as JitterOn Mix does
// (jitteron-mix/src/artificial/actions.rs and text.rs; this is those two in
// JavaScript, and should say the same for the same text).
//
// Actions are turned into the marks Grok acts out: `[tag]` for a sound at one
// place, `<tag>words</tag>` for a way to speak some words. What cannot be
// read, such as Markdown and web addresses, is taken out. All other words stay.

const sound = (tag, name, group, words) => ({ tag, name, group, style: false, words });
const style = (tag, name, group, words) => ({ tag, name, group, style: true, words });

const PAUSES = "Pauses";
const LAUGHTER = "Laughter and crying";
const MOUTH = "Mouth sounds";
const BREATH = "Breathing";
const VOLUME = "Volume";
const PITCH = "Pitch and speed";
const STYLE = "Style";

/**
 * Everything Grok can act out, by xAI's documentation (December 2026), and
 * the words people use for it: beginnings of words, or with a space, all of
 * the words.
 */
export const ACTIONS = [
  sound("pause", "Pause", PAUSES, ["paus", "beat"]),
  sound("long-pause", "Long pause", PAUSES, ["long pause", "long silence", "silence"]),
  sound("laugh", "Laugh", LAUGHTER, ["laugh", "lol", "lmao", "rofl"]),
  sound("chuckle", "Chuckle", LAUGHTER, ["chuckl", "snicker", "smirk", "grin", "grinn"]),
  sound("giggle", "Giggle", LAUGHTER, ["giggl", "titter"]),
  sound("cry", "Cry", LAUGHTER, ["cry", "cri", "sob", "sobb", "weep", "whimper"]),
  sound("tsk", "Tsk", MOUTH, ["tsk", "tut", "tutt"]),
  sound("tongue-click", "Click of the tongue", MOUTH, ["tongue click", "clicks tongue", "click tongue", "clicks her tongue", "clicks his tongue"]),
  sound("lip-smack", "Smack of the lips", MOUTH, ["lip smack", "smacks lips", "smack lips", "kiss", "smooch"]),
  sound("hum-tune", "Hum a tune", MOUTH, ["hum tune", "hum", "humm"]),
  sound("breath", "Breath", BREATH, ["deep breath", "breath", "pant"]),
  sound("inhale", "Breathe in", BREATH, ["breathes in", "breathe in", "inhal", "gasp"]),
  sound("exhale", "Breathe out", BREATH, ["breathes out", "breathe out", "exhal", "yawn"]),
  sound("sigh", "Sigh", BREATH, ["sigh", "groan", "moan"]),
  style("whisper", "Whisper", VOLUME, ["whisper"]),
  style("soft", "Soft", VOLUME, ["soft", "softer", "quiet", "quieter", "gentl", "tender"]),
  style("loud", "Loud", VOLUME, ["loud", "louder", "shout", "yell", "scream"]),
  style("build-intensity", "Getting more intense", VOLUME, ["build intensity", "building up", "more intense", "getting louder"]),
  style("decrease-intensity", "Calming down", VOLUME, ["decrease intensity", "calming down", "calms down", "getting quieter"]),
  style("higher-pitch", "Higher voice", PITCH, ["higher pitch", "high voice", "high pitched", "higher voice", "squeak"]),
  style("lower-pitch", "Lower voice", PITCH, ["lower pitch", "low voice", "deep voice", "lower voice"]),
  style("slow", "Slow", PITCH, ["slow", "slower"]),
  style("fast", "Fast", PITCH, ["fast", "faster", "quick", "hurried", "rushed"]),
  style("sing-song", "Sing-song", STYLE, ["sing song", "playful", "teas"]),
  style("singing", "Singing", STYLE, ["sing"]),
  style("emphasis", "Emphasis", STYLE, ["emphasis", "emphatic", "emphatically", "firm"]),
];

/** Things people do that cannot be heard: "smiles", but not "smile". */
const SILENT_WORDS = [
  "smil", "blush", "wink", "nod", "nodd", "wav", "lean", "hug", "hugg", "nuzzl", "cuddl", "shrug", "shrugg", "bow",
  "curtsi", "curtsy", "danc", "sit", "sitt", "stand", "walk", "look", "star", "point", "pok", "pat", "patt", "blink",
  "purr", "roll", "tilt", "rais", "jump", "turn", "run",
];

/** Something to do, but nothing to hear. */
export const SILENT = "silent";
/** No action: words like any others. */
export const WORDS = "words";

const ends = (word, stem, list) => word.startsWith(stem) && list.includes(word.slice(stem.length));
/** "laughs", "laughing" and "laughed" for "laugh". */
const is = (word, stem) => ends(word, stem, ["", "s", "e", "es", "ed", "ing", "ly", "y", "ter"]);
const isSilent = (word) => SILENT_WORDS.some((s) => ends(word, s, ["s", "es", "ed", "ing"])) || ["nervously", "shyly"].includes(word);
const byWord = (word, style) => ACTIONS.find((a) => a.style === style && a.words.some((w) => !w.includes(" ") && is(word, w)));

/**
 * What is meant by some words between marks: one of ACTIONS, SILENT or WORDS.
 * They have to begin with the action. Between round brackets (`sure` is
 * false) it may well be an ordinary remark, so there they have to be few as well.
 */
export function meaning(text, sure) {
  text = text.trim().toLowerCase();
  const exact = ACTIONS.find((a) => a.tag === text);
  if (exact) return exact;
  const words = text
    .replaceAll("-", " ")
    .split(/[^\p{Alphabetic}\p{N}']+/u)
    .filter((w) => w && !["i", "he", "she", "they"].includes(w));
  if (!words.length || words.length > (sure ? 12 : 4)) return WORDS;
  const phrase = ` ${words.join(" ")} `;
  const said = (w) => w.includes(" ") && phrase.includes(` ${w} `);
  // "softly laughs", "very slowly"
  let n = 0;
  while (n < words.length && (words[n].endsWith("ly") || words[n] === "very")) n++;
  const first = words.slice(0, n + 1);
  const firstOf = (style) => {
    for (const w of first) {
      const a = byWord(w, style);
      if (a) return a;
    }
    return null;
  };
  return ACTIONS.find((a) => a.words.some(said)) || firstOf(false) || firstOf(true) || (first.some(isSilent) ? SILENT : WORDS);
}

export const soundTag = (tag) => ACTIONS.some((a) => !a.style && a.tag === tag);
export const styleTag = (tag) => ACTIONS.some((a) => a.style && a.tag === tag);

// ---------------------------------------------------------------------------
// text
// ---------------------------------------------------------------------------
/** What the text is, which decides how actions are recognised. */
export const KIND = {
  /** Something to say. `*laughs*` is an action, and so is "haha". */
  say: "say",
  /** Part of a longer text, where asterisks are for emphasis. */
  read: "read",
};

// what \w and \b mean for every script, not only for English
const W = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}";
const NO_WORD_BEFORE = `(?<![${W}])`;
const NO_WORD_AFTER = `(?![${W}])`;
const re = (source, flags = "gu") => new RegExp(source, flags);

const LINK = /!?\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"\n]*")?\)/gu;
const ADDRESS = re(`${NO_WORD_BEFORE}(?:https?://|www\\.)\\S+`, "giu");
const LINE_START = /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+•][ \t]+|(?:[-*_=][ \t]*){3,}$|```.*$)/gmu;
const HTML_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)[^<>\n]{0,200}>/gu;
const BRACKETS = /\[([^[\]]*)\]/gu;
const EMOJI = /[\p{So}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]/gu;
const MARK_BEFORE = re(`(^|[^${W}*~])(?:\\*+|_+|~+)(\\S)`);
const MARK_AFTER = re(`([^\\s*~])(?:\\*+|~+)($|[^${W}*~])`);
const UNDERSCORE_AFTER = re(`([^\\s_])_+($|[^${W}])`);
const IN_BRACKETS = /\[{1,2}([^[\]\n]{1,60})\]{1,2}/gu;
const ME = re(`^[ \\t]*/me${NO_WORD_AFTER}([^\\n]*)`, "gimu");
const IN_ASTERISKS = /\*{1,2}([^\s*](?:[^*\n]{0,158}[^\s*])?)\*{1,2}/gu;
const IN_ROUND = /\(([^()\n]{1,60})\)/gu;
const LAUGH = re(`${NO_WORD_BEFORE}(?:lmao|rofl)${NO_WORD_AFTER}`, "giu");
const CHUCKLE = re(`${NO_WORD_BEFORE}(?:ha(?:ha)+|hehe+|hee+|heh+|lol)${NO_WORD_AFTER}`, "giu");
const STYLE_MARK = /<(\/?)([a-z-]+)>/gu;
const EMPTY_STYLE = /<([a-z-]+)>\s*<\/([a-z-]+)>/gu;
const DOTS = /(?:\u2026|\.{3,})+[?!.,;:"')\]]*(?:<\/[a-z-]+>)*/gu;
const ANY_MARK = /\[([a-z-]+)\]|<\/?([a-z-]+)>/gu;
const hasWords = (s) => /[\p{Alphabetic}\p{N}]/u.test(s);

/** The text to send to the voice; empty if there is nothing in it to say. */
export function clean(text, kind, how) {
  return finished(balanced(stripped(text, kind), []), how);
}

/** Whether there is anything for Grok to act out. */
export function hasMarks(text) {
  return withoutMarks(text) !== collapse(text);
}

/**
 * The text to send to the voice, cut wherever the speed changes: after every
 * "...". Dots with nothing to say before them do not count. `second` is the
 * speed to begin with. Gives { pieces: [{ text, second }], second: the speed
 * to go on with after this text }. `how` is { natural, mood, pace }.
 */
export function pieces(text, kind, how, second = false) {
  if (how.pace === "steady") {
    const t = clean(text, kind, how);
    return { pieces: t ? [{ text: t, second: false }] : [], second: false };
  }
  const s = stripped(text, kind);
  const out = [];
  const open = [];
  let start = 0;
  // closing marks belong to the dots
  const cuts = [...s.matchAll(DOTS)].map((m) => [m.index + m[0].length, true]);
  for (const [end, dotted] of [...cuts, [s.length, false]]) {
    const t = finished(balanced(s.slice(start, end).trim(), open), how);
    start = end;
    if (!t) continue;
    out.push({ text: t, second });
    if (dotted) second = !second;
  }
  return { pieces: out, second };
}

/**
 * Make sure that every style that begins also ends, and the other way round.
 * `open` are those that go on from the text before; afterwards, those that go
 * on after this one.
 */
function balanced(s, open) {
  let out = open.map((t) => `<${t}>`).join("");
  let at = 0;
  for (const m of s.matchAll(STYLE_MARK)) {
    const tag = m[2];
    if (!styleTag(tag)) continue;
    out += s.slice(at, m.index);
    at = m.index + m[0].length;
    if (!m[1]) {
      out += m[0];
      open.push(tag);
      continue;
    }
    const i = open.lastIndexOf(tag);
    if (i < 0) continue;
    // those inside it end first, and begin again after it
    const inside = open.splice(i + 1);
    open.pop();
    for (const t of [...inside].reverse()) out += `</${t}>`;
    out += m[0];
    for (const t of inside) out += `<${t}>`;
    open.push(...inside);
  }
  out += s.slice(at);
  for (const t of [...open].reverse()) out += `</${t}>`;
  // styles with nothing in them
  for (;;) {
    const less = out.replace(EMPTY_STYLE, (all, a, b) => (a === b ? " " : all));
    if (less === out) return out;
    out = less;
  }
}

/** Stands around the name of a style that was asked for in words, until it is known what for. */
const CUE = "\u0001";

/** Only what is to be spoken, with the marks for what is to be acted out. */
function stripped(text, kind) {
  let s = String(text).replace(/\p{Cc}/gu, (c) => (/[\t\n\v\f\r\x85]/.test(c) ? c : ""));
  s = s.replace(/[’‘ʼ]/g, "'").replace(/[“”„«»]/g, '"');
  // "[laugh](softly)" is not a link
  s = s.replace(LINK, (all, words, to) => (/[./#:]/.test(to) ? words : all));
  s = s.replace(ADDRESS, " ");
  s = s.replace(LINE_START, "");
  s = s.replace(HTML_TAG, (all, close, name) => {
    const tag = name.toLowerCase();
    return styleTag(tag) ? `<${close}${tag}>` : " ";
  });
  s = acted(s, kind);
  // brackets mean something to Grok
  s = s.replace(BRACKETS, (all, inner) => (soundTag(inner) ? all : inner));
  s = s.replace(/[`|\u00ad\u200b\ufeff]/g, " ").replaceAll("~~", "");
  s = s.replace(EMOJI, (c) => ("°©®™№".includes(c) ? c : " "));
  // marks next to a word, but not the ones in "2 * 3" or "snake_case"
  s = s.replace(MARK_BEFORE, "$1$2");
  s = s.replace(MARK_AFTER, "$1$2");
  return s.replace(UNDERSCORE_AFTER, "$1$2");
}

/** Put Grok's marks in place of what people write for them. */
function acted(s, kind) {
  const act = (words, sure, or) => {
    const m = meaning(words, sure);
    if (m === SILENT) return kind === KIND.say ? " " : or;
    if (m === WORDS) return or;
    return m.style ? `${CUE}${m.tag}${CUE}` : ` [${m.tag}] `;
  };
  s = s.replace(IN_BRACKETS, (all, inner) => act(inner, true, all));
  if (kind === KIND.say) {
    s = s.replace(ME, (all, rest) => act(rest, true, " "));
    s = s.replace(IN_ASTERISKS, (all, inner) => act(inner, true, all));
  }
  s = s.replace(IN_ROUND, (all, inner) => act(inner, false, all));
  if (kind === KIND.say) s = s.replace(LAUGH, "[laugh]").replace(CHUCKLE, "[chuckle]");
  return s.split(/(?<=\n)/).map(styled).join("");
}

/**
 * A style asked for in words is for what follows it, up to the next one or
 * the end of the line. With nothing after it, it is for what came before.
 */
function styled(line) {
  const parts = line.split(CUE);
  const spoken = [{ styles: [], text: parts[0] }];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const last = spoken.at(-1);
    if (hasWords(last.text)) spoken.push({ styles: [parts[i]], text: parts[i + 1] });
    else {
      last.styles.push(parts[i]);
      last.text += parts[i + 1];
    }
  }
  if (spoken.length > 1 && !hasWords(spoken.at(-1).text)) {
    const { styles, text } = spoken.pop();
    spoken.at(-1).styles.push(...styles);
    spoken.at(-1).text += text;
  }
  let out = "";
  for (const { styles, text } of spoken) {
    if (!styles.length) {
      out += text;
      continue;
    }
    out += " " + styles.map((t) => `<${t}>`).join("") + text.trim() + [...styles].reverse().map((t) => `</${t}>`).join("") + text.slice(text.trimEnd().length);
  }
  return out;
}

/** With its pauses and tone; empty if there is nothing in it to say. */
function finished(s, how) {
  s = collapse(how.natural ? naturalPauses(s) : s);
  const said = withoutMarks(s);
  // a laugh on its own is fine; dots and dashes are not
  if (!s || (said && !hasWords(said))) return "";
  if (how.natural) s = wrapped(s, how.mood <= 0.22 ? ["soft", "slow"] : how.mood <= 0.38 ? ["soft"] : []);
  return onePause(s);
}

function collapse(s) {
  return s.split(/\s+/).filter(Boolean).join(" ");
}

function naturalPauses(s) {
  // not where a pause is asked for already
  const after = (text, find, put) => text.replace(find, (all, at) => (/^\s*\[(?:long-)?pause\]/.test(text.slice(at + all.length)) ? all : put));
  s = after(s, /\u2026|\.{3,}/gu, "… [pause]");
  return onePause(after(s, /\s+(?:—|–|--)\s+/gu, " [pause] "));
}

function onePause(s) {
  return s.replace(/\[pause\](?:\s*\[(?:long-)?pause\])+/g, "[pause]");
}

function wrapped(s, tags) {
  for (const tag of tags) if (!s.includes(`<${tag}>`)) s = `<${tag}>${s}</${tag}>`;
  return s;
}

function withoutMarks(s) {
  return collapse(s.replace(ANY_MARK, (all, a, b) => ((a && soundTag(a)) || (b && styleTag(b)) ? " " : all)));
}
