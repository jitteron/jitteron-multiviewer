// The full avatar profile shown from search: what Directory.profile() asks for
// and how it gathers the replies (decoded messages, as the agent emits them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Directory, ageOf } from "../client/src/session/directory.js";
import { stringToBytes, bytesToString } from "../client/src/net/codec.js";

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const THEM = "cccccccc-0000-4000-8000-000000000009";
const NULL = "00000000-0000-0000-0000-000000000000";
const b = (s) => stringToBytes(s);

function fakeAgent() {
  const sent = [];
  let listener = null;
  const agent = {
    agentId: ME,
    sessionId: "ssssssss-0000-4000-8000-000000000001",
    region: { circuit: { send: (name, blocks) => sent.push({ name, blocks }) } },
    on: (ev, fn) => ev === "directory" && (listener = fn),
  };
  const dir = new Directory(agent);
  return { dir, sent, reply: (name, blocks) => listener(name, blocks) };
}

test("profile asks for properties, picks, classifieds and notes", () => {
  const { dir, sent } = fakeAgent();
  const cancel = dir.profile(THEM, () => {});
  assert.deepEqual(sent.map((m) => m.name), ["AvatarPropertiesRequest", "GenericMessage", "GenericMessage", "GenericMessage"]);
  assert.equal(sent[0].blocks.AgentData.AvatarID, THEM);
  const methods = sent.slice(1).map((m) => bytesToString(m.blocks.MethodData.Method));
  assert.deepEqual(methods, ["avatarpicksrequest", "avatarclassifiedsrequest", "avatarnotesrequest"]);
  assert.equal(bytesToString(sent[1].blocks.ParamList[0].Parameter), THEM);
  cancel();
});

test("no notes request for your own profile", () => {
  const { dir, sent } = fakeAgent();
  dir.profile(ME, () => {})();
  assert.ok(!sent.some((m) => m.name === "GenericMessage" && bytesToString(m.blocks.MethodData.Method) === "avatarnotesrequest"));
});

test("profile gathers every part as it arrives", () => {
  const { dir, reply } = fakeAgent();
  const updates = [];
  const cancel = dir.profile(THEM, (p) => updates.push(p));
  reply("AvatarPropertiesReply", {
    AgentData: [{ AgentID: ME, AvatarID: THEM }],
    PropertiesData: [{ ImageID: "11111111-0000-4000-8000-000000000001", FLImageID: NULL, PartnerID: NULL, AboutText: b("Hi"), FLAboutText: b("Offline me"), BornOn: b("1/2/2007"), ProfileURL: b("https://example.com/"), CharterMember: b(""), Flags: 20 }],
  });
  reply("AvatarInterestsReply", {
    AgentData: [{ AgentID: ME, AvatarID: THEM }],
    PropertiesData: [{ WantToMask: 0b101, WantToText: b("chat"), SkillsMask: 0b10000, SkillsText: b(""), LanguagesText: b("Norsk") }],
  });
  const group = (n) => ({ GroupPowers: 0n, AcceptNotices: true, GroupTitle: b("Member"), GroupID: `b1000000-0000-4000-8000-00000000000${n}`, GroupName: b(`Group ${n}`), GroupInsigniaID: NULL });
  reply("AvatarGroupsReply", { AgentData: [{ AgentID: ME, AvatarID: THEM }], GroupData: [group(1)], NewGroupData: [{ ListInProfile: true }] });
  reply("AvatarGroupsReply", { AgentData: [{ AgentID: ME, AvatarID: THEM }], GroupData: [group(2)], NewGroupData: [{ ListInProfile: true }] });
  reply("AvatarPicksReply", { AgentData: [{ AgentID: ME, TargetID: THEM }], Data: [{ PickID: "e1000000-0000-4000-8000-000000000001", PickName: b("Beach") }] });
  reply("AvatarClassifiedReply", { AgentData: [{ AgentID: ME, TargetID: THEM }], Data: [] });
  reply("AvatarNotesReply", { AgentData: [{ AgentID: ME }], Data: [{ TargetID: THEM, Notes: b("met at the plaza") }] });
  // another avatar's parts are not this profile's
  reply("AvatarPicksReply", { AgentData: [{ AgentID: ME, TargetID: ME }], Data: [{ PickID: "e1000000-0000-4000-8000-000000000002", PickName: b("Home") }] });

  const p = updates.at(-1);
  assert.equal(updates.length, 7);
  assert.equal(p.properties.about, "Hi");
  assert.equal(p.properties.flAbout, "Offline me");
  assert.equal(p.properties.url, "https://example.com/");
  assert.deepEqual(p.interests, { wantTo: ["Build", "Meet"], wantToText: "chat", skills: ["Scripting"], skillsText: "", languages: "Norsk" });
  assert.deepEqual(p.groups.map((g) => g.name), ["Group 1", "Group 2"]);
  assert.deepEqual(p.picks.map((x) => x.name), ["Beach"]);
  assert.deepEqual(p.classifieds, []);
  assert.equal(p.notes, "met at the plaza");
  assert.equal(p.done, undefined);
  cancel();
  reply("AvatarNotesReply", { AgentData: [{ AgentID: ME }], Data: [{ TargetID: THEM, Notes: b("late") }] });
  assert.equal(updates.length, 7, "no updates after cancel");
});

test("properties still answer the plain avatar() lookup", async () => {
  const { dir, reply } = fakeAgent();
  const p = dir.avatar(THEM);
  reply("AvatarPropertiesReply", {
    AgentData: [{ AgentID: ME, AvatarID: THEM }],
    PropertiesData: [{ ImageID: NULL, FLImageID: NULL, PartnerID: NULL, AboutText: b("Hello"), FLAboutText: b(""), BornOn: b(""), ProfileURL: b(""), CharterMember: b(""), Flags: 0 }],
  });
  assert.equal((await p).about, "Hello");
});

test("pick details and saving notes", async () => {
  const { dir, sent, reply } = fakeAgent();
  const pick = dir.pick(THEM, "e1000000-0000-4000-8000-000000000001");
  const req = sent.at(-1);
  assert.equal(bytesToString(req.blocks.MethodData.Method), "pickinforequest");
  assert.deepEqual(req.blocks.ParamList.map((x) => bytesToString(x.Parameter)), [THEM, "e1000000-0000-4000-8000-000000000001"]);
  reply("PickInfoReply", { AgentData: [{ AgentID: ME }], Data: [{ PickID: "e1000000-0000-4000-8000-000000000001", CreatorID: THEM, TopPick: false, ParcelID: NULL, Name: b("Beach"), Desc: b("Sand"), SnapshotID: NULL, User: b("Sunset Beach"), OriginalName: b("Beach"), SimName: b("Mock Region"), PosGlobal: [256140, 256130, 25], SortOrder: 0, Enabled: true }] });
  const d = await pick;
  assert.equal(d.desc, "Sand");
  assert.equal(d.parcel, "Sunset Beach");
  assert.equal(d.sim, "Mock Region");

  dir.saveNotes(THEM, "friendly");
  const upd = sent.at(-1);
  assert.equal(upd.name, "AvatarNotesUpdate");
  assert.equal(upd.blocks.Data.TargetID, THEM);
  assert.equal(bytesToString(upd.blocks.Data.Notes), "friendly");
});

test("a profile that gets no answer is marked done", async () => {
  const { dir } = fakeAgent();
  const p = await new Promise((resolve) => dir.profile(THEM, (x) => x.done && resolve(x), 20));
  assert.equal(p.properties, undefined);
});

test("age from BornOn", () => {
  const now = new Date(2026, 11, 10);
  assert.equal(ageOf("1/2/2007", now), "19 years, 11 months");
  assert.equal(ageOf("12/10/2025", now), "1 year");
  assert.equal(ageOf("11/20/2026", now), "20 days");
  assert.equal(ageOf("12/10/2026", now), "today");
  assert.equal(ageOf("", now), "");
  assert.equal(ageOf("2007-01-02", now), "");
});
