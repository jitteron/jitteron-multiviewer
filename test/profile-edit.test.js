// Editing your own profile: the messages Directory sends for properties,
// interests, picks, classifieds and the display name.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Directory, fitBytes, maskOf, maskNames, WANT_TO, SKILLS, classifiedFlags, readClassifiedFlags, CLASSIFIED_FLAG,
} from "../client/src/session/directory.js";
import { bytesToString } from "../client/src/net/codec.js";

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const PIC = "dddddddd-0000-4000-8000-000000000002";
const NULL = "00000000-0000-0000-0000-000000000000";

function fakeAgent(caps = {}) {
  const sent = [], posts = [];
  const listeners = new Map();
  const agent = {
    agentId: ME,
    sessionId: "ssssssss-0000-4000-8000-000000000001",
    position: [10, 20, 30],
    region: { originX: 256000, originY: 256512, caps, circuit: { send: (name, blocks) => sent.push({ name, blocks }) } },
    caps: {
      llsd: async (url, body) => (posts.push({ url, body }), {}),
      get: async (url) => (posts.push({ url }), { agents: [{ display_name: "Shiny", username: "me.resident", is_display_name_default: false, display_name_next_update: "2030-01-01T00:00:00Z" }] }),
    },
    on: (ev, fn) => {
      listeners.set(ev, fn);
      return () => listeners.delete(ev);
    },
    emit: (ev, ...a) => listeners.get(ev)?.(...a),
  };
  return { dir: new Directory(agent), agent, sent, posts };
}

test("fitBytes ends with a zero and never splits a character", () => {
  assert.deepEqual([...fitBytes("ab", 10)], [97, 98, 0]);
  const cut = fitBytes("aææ", 5); // a(1) æ(2) æ(2): only a and one æ fit before the zero
  assert.equal(cut.length, 4);
  assert.equal(bytesToString(cut), "aæ");
});

test("interest names and masks go both ways", () => {
  const m = maskOf(["Explore", "Hire", "nonsense"], WANT_TO);
  assert.equal(m, (1 << 1) | (1 << 7));
  assert.deepEqual(maskNames(m, WANT_TO), ["Explore", "Hire"]);
  assert.equal(maskOf([], SKILLS), 0);
});

test("saveProperties sends AvatarPropertiesUpdate", () => {
  const { dir, sent } = fakeAgent();
  dir.saveProperties({ image: PIC, about: "Hello", flAbout: "Life", url: "https://x.test", allowPublish: false, maturePublish: true });
  assert.equal(sent[0].name, "AvatarPropertiesUpdate");
  const p = sent[0].blocks.PropertiesData;
  assert.equal(p.ImageID, PIC);
  assert.equal(p.FLImageID, NULL);
  assert.equal(bytesToString(p.AboutText), "Hello");
  assert.equal(bytesToString(p.FLAboutText), "Life");
  assert.equal(bytesToString(p.ProfileURL), "https://x.test");
  assert.equal(p.AllowPublish, false);
  assert.equal(p.MaturePublish, true);
});

test("saveInterests sends masks and texts", () => {
  const { dir, sent } = fakeAgent();
  dir.saveInterests({ wantTo: ["Build"], skills: ["Scripting"], wantToText: "w", skillsText: "s", languages: "Norsk" });
  const p = sent[0].blocks.PropertiesData;
  assert.equal(sent[0].name, "AvatarInterestsUpdate");
  assert.equal(p.WantToMask, 1);
  assert.equal(p.SkillsMask, 1 << 4);
  assert.equal(bytesToString(p.LanguagesText), "Norsk");
});

test("a new pick is where the agent stands, an edit keeps its id", () => {
  const { dir, sent } = fakeAgent();
  const id = dir.savePick({ name: "Home", desc: "Nice" });
  const d = sent[0].blocks.Data;
  assert.equal(sent[0].name, "PickInfoUpdate");
  assert.equal(d.PickID, id);
  assert.equal(d.CreatorID, ME);
  assert.deepEqual(d.PosGlobal, [256010, 256532, 30]);
  assert.equal(d.Enabled, true);
  assert.equal(dir.savePick({ id: PIC, name: "x", global: [1, 2, 3] }), PIC);
  assert.deepEqual(sent[1].blocks.Data.PosGlobal, [1, 2, 3]);
  dir.deletePick(PIC);
  assert.equal(sent[2].name, "PickDelete");
  assert.equal(sent[2].blocks.Data.PickID, PIC);
});

test("classified flags as the desktop viewer writes them", () => {
  assert.equal(classifiedFlags({}), CLASSIFIED_FLAG.INC_PG);
  assert.equal(classifiedFlags({ mature: true, autoRenew: true }), CLASSIFIED_FLAG.INC_MATURE | CLASSIFIED_FLAG.AUTO_RENEW);
  assert.deepEqual(readClassifiedFlags(CLASSIFIED_FLAG.MATURE), { mature: true, autoRenew: false });
  assert.deepEqual(readClassifiedFlags(classifiedFlags({ mature: true, autoRenew: true })), { mature: true, autoRenew: true });
});

test("saveClassified sends the price, category and flags", () => {
  const { dir, sent } = fakeAgent();
  dir.saveClassified({ name: "Shop", desc: "Things", category: 1, price: 75, autoRenew: true });
  const d = sent[0].blocks.Data;
  assert.equal(sent[0].name, "ClassifiedInfoUpdate");
  assert.equal(d.PriceForListing, 75);
  assert.equal(d.Category, 1);
  assert.equal(d.ClassifiedFlags, CLASSIFIED_FLAG.INC_PG | CLASSIFIED_FLAG.AUTO_RENEW);
  dir.deleteClassified(d.ClassifiedID);
  assert.equal(sent[1].name, "ClassifiedDelete");
});

test("display name: read with GetDisplayNames, set with SetDisplayName and its event-queue reply", async () => {
  assert.equal(await fakeAgent().dir.displayName(), null); // no display names on this grid
  const { dir, agent, posts } = fakeAgent({ GetDisplayNames: "https://cap/get", SetDisplayName: "https://cap/set" });
  const dn = await dir.displayName();
  assert.equal(dn.displayName, "Shiny");
  assert.equal(dn.username, "me.resident");
  assert.equal(posts[0].url, `https://cap/get/?ids=${ME}`);
  const done = dir.setDisplayName("Shiny", "Shinier");
  await Promise.resolve();
  assert.deepEqual(posts[1], { url: "https://cap/set", body: { display_name: ["Shiny", "Shinier"] } });
  agent.emit("display-name-reply", { status: 200, content: { display_name: "Shinier" } });
  assert.equal((await done).display_name, "Shinier");
  const refused = dir.setDisplayName("Shinier", "Bad");
  agent.emit("display-name-reply", { status: 400, reason: "Too soon" });
  await assert.rejects(refused, /Too soon/);
});
