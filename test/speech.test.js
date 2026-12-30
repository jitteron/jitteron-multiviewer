// Artificial speech (client/src/mcp/speech-text.js, speech.js): the text
// that goes to the voice and how the voice is set, which should be as in
// JitterOn Mix: these are its tests (jitteron-mix/src/artificial/). The tool
// itself is tested in mcp.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";

const { ACTIONS, SILENT, WORDS, KIND, meaning, clean, pieces, hasMarks } = await import("../client/src/mcp/speech-text.js");
const { DEFAULTS, checkSettings, speed, height, askedSpeed, describe, spoken, cutAtPauses, toWav, fadeEdges } = await import("../client/src/mcp/speech.js");
const { decodeWav } = await import("../client/src/mcp/sound.js");

const tag = (text, sure) => {
  const m = meaning(text, sure);
  return m === SILENT || m === WORDS ? m : m.tag;
};
const how = (more = {}) => ({ ...DEFAULTS, ...more });
const say = (s) => clean(s, KIND.say, how());
const read = (s) => clean(s, KIND.read, how());

test("actions: every one is known by its own names, and people say it in many ways", () => {
  assert.equal(ACTIONS.length, 26);
  for (const a of ACTIONS) {
    for (const text of [a.tag, a.tag.toUpperCase(), a.tag.replaceAll("-", " ")]) assert.deepEqual([tag(text, true), tag(text, false)], [a.tag, a.tag], text);
  }
  for (const [text, want] of [
    ["laughs", "laugh"],
    ["she laughs", "laugh"],
    ["laughing out loud", "laugh"],
    ["softly laughs", "laugh"],
    ["giggling", "giggle"],
    ["sighs deeply", "sigh"],
    ["gasps", "inhale"],
    ["takes a deep breath", "breath"],
    ["sobbing", "cry"],
    ["clicks tongue", "tongue-click"],
    ["Whispering", "whisper"],
    ["shouts", "loud"],
    ["in a deep voice", "lower-pitch"],
    ["sings", "singing"],
    ["very quickly", "fast"],
    ["laughs and hugs you while we all dance around", "laugh"],
    ["waves", "silent"],
    ["smiles and nods", "silent"],
    ["very important", "words"],
    ["look", "words"],
    ["star", "words"],
    ["human", "words"],
    ["I was walking home", "words"],
  ]) assert.equal(tag(text, true), want, text);
});

test("actions: remarks in round brackets are not actions", () => {
  for (const text of ["the crying game", "he was laughing at the time", "see page 4", "laughter is the best medicine there is"]) assert.equal(tag(text, false), "words", text);
  assert.equal(tag("nervously giggles", false), "giggle");
  assert.equal(tag("sighs deeply", false), "sigh");
});

test("text: every action gets through however it is written", () => {
  for (const a of ACTIONS) {
    const name = a.tag.replaceAll("-", " ");
    if (a.style) {
      const want = `<${a.tag}>come here</${a.tag}>`;
      for (const s of [want, `<${a.tag.toUpperCase()}>come here</${a.tag}>`, `[${a.tag}] come here`, `(${name}) come here`]) {
        assert.equal(say(s), want, s);
        assert.equal(read(s), want, s);
      }
      assert.equal(say(`*${name}* come here`), want);
    } else {
      const want = `Well [${a.tag}] yes`;
      for (const s of [want, `Well (${name}) yes`, `Well [${a.tag.toUpperCase()}] yes`]) {
        assert.equal(say(s), want, s);
        assert.equal(read(s), want, s);
      }
      assert.equal(say(`Well *${name}* yes`), want);
      assert.equal(say(`*${name}*`), `[${a.tag}]`);
    }
  }
});

test("text: no words are lost", () => {
  assert.equal(say("I *really* mean it, _all_ of it, ~every~ **single word of it**"), "I really mean it, all of it, every single word of it");
  assert.equal(say("It is 50% off & costs $5 (or 4 € in Oslo) [for now] 🎉"), "It is 50% off & costs $5 (or 4 € in Oslo) for now");
  assert.equal(say("Don’t say “no” at 20°"), "Don't say \"no\" at 20°");
  assert.equal(say("2 * 3 * 4 and 2*3*4"), "2 * 3 * 4 and 2*3*4");
  assert.equal(say("Blåbær, øl og naïve café नमस्ते"), "Blåbær, øl og naïve café नमस्ते");
  assert.equal(say("a < b and b > c"), "a < b and b > c");
});

test("text: what cannot be heard is left out", () => {
  assert.equal(say("*waves* Hello there! (smiling warmly) How are you?"), "Hello there! How are you?");
  assert.equal(say("See https://example.com/x?y=1 for more"), "See for more");
  assert.equal(say("/me walks off\nBye"), "Bye");
  assert.equal(say("/me laughs\nBye"), "[laugh] Bye");
  assert.equal(say("*smiles*"), "");
  assert.equal(say("!!"), "");
});

test("text: a style is for what follows, and styles are always closed and in order", () => {
  assert.equal(say("(whispering) come here (loudly) or go"), "<whisper>come here</whisper> <loud>or go</loud>");
  assert.equal(say("First this. (softly) (slowly) Then that."), "First this. <soft><slow>Then that.</slow></soft>");
  assert.equal(say("come here (whispering)"), "<whisper>come here</whisper>");
  assert.equal(say("*whispers* one\ntwo"), "<whisper>one</whisper> two");
  assert.equal(say("<soft>one <slow>two</soft> three"), "<soft>one <slow>two</slow></soft><slow> three</slow>");
  assert.equal(say("one</loud> two"), "one two");
  assert.equal(say("<whisper></whisper>one"), "one");
});

test("text: laughs, pauses and the mood come through", () => {
  assert.equal(say("Haha, that is good (laughing)"), "[chuckle], that is good [laugh]");
  assert.equal(say("Well... I wait — here"), "Well… [pause] I wait [pause] here");
  assert.equal(say("Well... [long-pause] yes <b>now</b>"), "Well... [long-pause] yes now");
  for (const kind of [KIND.say, KIND.read]) {
    assert.equal(clean("Oh no", kind, how({ mood: 0.1 })), "<slow><soft>Oh no</soft></slow>");
    assert.equal(clean("Oh no", kind, how({ mood: 0.3 })), "<soft>Oh no</soft>");
    assert.equal(clean("Oh... no", kind, how({ mood: 0.1, natural: false })), "Oh... no");
  }
  assert.ok(hasMarks("a [laugh]") && hasMarks("<loud>a</loud>") && !hasMarks("a  [b] <c>"));
});

test("text: reading keeps every word", () => {
  assert.equal(read("## The *very* first **chapter**"), "The very first chapter");
  assert.equal(read("He _really_ paid $5 & got 10% (smiling)."), "He really paid $5 & got 10% (smiling).");
  assert.equal(read("She said *slowly* and lol"), "She said slowly and lol");
  assert.equal(read('- See [the manual](https://x.y/z "t") for `code`\n- 2 * 3 = 6, 2*3, snake_case_name'), "See the manual for code 2 * 3 = 6, 2*3, snake_case_name");
  assert.equal(read("<p>One</p> < two"), "One < two");
  assert.equal(read("* * *"), "");
  assert.equal(read("---"), "");
});

test("text: the speed changes at every three dots", () => {
  const h = how({ pace: "slowFaster", natural: false });
  const cut = (s, second) => {
    const r = pieces(s, KIND.say, h, second);
    return [r.pieces.map((p) => [p.text, p.second]), r.second];
  };
  assert.deepEqual(cut("One... two… three", false), [[["One...", false], ["two…", true], ["three", false]], false]);
  assert.deepEqual(cut("Really...? Yes.", false), [[["Really...?", false], ["Yes.", true]], true]);
  assert.deepEqual(cut("And then...", true), [[["And then...", true]], false]);
  assert.deepEqual(cut("(loudly) Now...", false), [[["<loud>Now...</loud>", false]], true]);
  assert.deepEqual(cut("...hello", false), [[["hello", false]], false]);
  assert.deepEqual(cut("No dots. At all", true), [[["No dots. At all", true]], true]);
  assert.deepEqual(cut("(whispering) come... <soft>over... here</soft> now", false)[0].map((p) => p[0]), ["<whisper>come...</whisper>", "<whisper><soft>over...</soft></whisper>", "<whisper><soft>here</soft> now</whisper>"]);
  // steady, the dots are only dots
  assert.equal(pieces("One... two", KIND.read, how({ natural: false }), true).pieces.length, 1);
});

test("settings: what is left out is as usual, and what makes no sense is refused", () => {
  assert.deepEqual(checkSettings({}), DEFAULTS);
  assert.deepEqual(checkSettings({ voice: " Luna ", rate: 20, pitch: -1.5, mood: 1, natural: false, pace: "fastSlower" }), { voice: "luna", rate: 20, pitch: -1.5, mood: 1, natural: false, pace: "fastSlower" });
  for (const [bad, why] of [[{ voice: "a/../b" }, /voice is/], [{ rate: 500 }, /rate is .*-30 to 50/], [{ pitch: -40 }, /pitch is/], [{ mood: 7 }, /mood is/], [{ mood: "x" }, /mood is/], [{ pace: "wobbly" }, /pace is one of: steady, slowFaster, fastSlower/]]) {
    assert.throws(() => checkSettings(bad), why);
  }
});

test("settings: rate, mood, pace and pitch become the speed to ask for, as in the Mix", () => {
  const given = [[0, 0.5], [20, 0.5], [50, 0.5], [-30, 0], [0, 0], [0, 1]];
  assert.deepEqual(given.map(([rate, mood]) => speed(how({ rate, mood }))), [1, 1.2, 1.5, 0.7, 0.9, 1.08]);
  const both = (pace, rate) => [false, true].map((second) => speed(how({ pace, rate }), second));
  assert.deepEqual(both("steady", 10), [1.1, 1.1]);
  assert.deepEqual(both("slowFaster", 0), [0.8, 1.1]);
  assert.deepEqual(both("fastSlower", 0), [1.25, 0.9]);
  assert.deepEqual(both("slowFaster", 20), [1, 1.3]);
  // the pitch leaves the speed as it was
  for (const pitch of [-4, -1.5, 0, 2, 4]) assert.ok(Math.abs(askedSpeed(how({ pitch })) * height(how({ pitch })) - 1) < 0.001, `${pitch}`);
  assert.equal(askedSpeed(how({ pitch: 4, rate: -30 })), 0.7);
  assert.equal(describe(how()), "Eve");
  assert.equal(describe(how({ rate: 10, pitch: -1.5, mood: 0.9, pace: "fastSlower", natural: false })), "Eve, rate +10%, pitch -1.5, happy, fast then slower, without natural pauses");
  assert.deepEqual(spoken("Slow... quick", how({ pace: "slowFaster", natural: false })), [{ text: "Slow...", speed: 0.8 }, { text: "quick", speed: 1.1 }]);
  assert.deepEqual(spoken("*smiles*", how()), []);
});

test("sound: long speech is cut where it is quiet, and goes out as a WAV file", () => {
  // 70 seconds at 100 Hz: loud, but for a second of silence from 25 and from 52
  const rate = 100;
  const pcm = Float32Array.from({ length: 70 * rate }, (_, i) => ((i >= 2500 && i < 2600) || (i >= 5200 && i < 5300) ? 0 : 0.5));
  const parts = cutAtPauses(pcm, 30, rate);
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((n, p) => n + p.length, 0), pcm.length);
  assert.ok(parts.every((p) => p.length <= 30 * rate));
  assert.ok(parts[0].length > 2500 && parts[0].length < 2600, `${parts[0].length}`);
  assert.ok(parts[0].length + parts[1].length > 5200 && parts[0].length + parts[1].length < 5300);
  assert.equal(cutAtPauses(pcm.subarray(0, 3000), 30, rate).length, 1);

  const faded = fadeEdges(new Float32Array(100).fill(1), 10);
  assert.deepEqual([faded[0], faded[5], faded[50], faded[99]], [0, 0.5, 1, 0]);
  const back = decodeWav(toWav(Float32Array.from([0, 0.5, -1, 2]), 44100));
  assert.equal(back.rate, 44100);
  assert.deepEqual([...back.channels[0]].map((v) => Math.round(v * 100) / 100), [0, 0.5, -1, 1]);
});
