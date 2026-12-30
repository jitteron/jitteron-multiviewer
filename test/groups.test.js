// Group management (session/groups.js): what it sends and how it reads the
// replies (decoded messages, as the agent emits them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Groups, GP, ROLE_UPDATE, toPowers, splitNotice, parseNoticeBucket } from "../client/src/session/groups.js";
import { stringToBytes, bytesToString } from "../client/src/net/codec.js";

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const GROUP = "99999999-0000-4000-8000-000000000001";
const BOB = "bbbbbbbb-0000-4000-8000-000000000002";
const NULL = "00000000-0000-0000-0000-000000000000";
const b = (s) => stringToBytes(s);

function fakeAgent() {
  const sent = [];
  const ims = [];
  const listeners = {};
  const agent = {
    agentId: ME,
    sessionId: "ssssssss-0000-4000-8000-000000000001",
    groups: [],
    region: { circuit: { send: (name, blocks) => sent.push({ name, blocks }) } },
    on: (ev, fn) => (listeners[ev] ||= []).push(fn),
    emit: (ev, ...args) => (listeners[ev] || []).forEach((fn) => fn(...args)),
    sendIM: (to, text, opts) => ims.push({ to, text, ...opts }),
    activateGroup: (id) => sent.push({ name: "ActivateGroup", id }),
  };
  const groups = new Groups(agent);
  return { agent, groups, sent, ims, reply: (name, blocks) => agent.emit("group", name, blocks) };
}

test("powers come as U64, numbers or the event queue's big-endian bytes", () => {
  assert.equal(toPowers(5n), 5n);
  assert.equal(toPowers(6), 6n);
  assert.equal(toPowers(new Uint8Array([0, 0, 4, 0, 0, 0, 0, 2])), (4n << 40n) | 2n);
  assert.equal(toPowers(undefined), 0n);
  assert.equal(GP.NOTICES_SEND, 1n << 42n);
});

test("a notice reads as subject|message, its bucket as attachment and group", () => {
  assert.deepEqual(splitNotice("Party|Tonight at 8|bring hats"), { subject: "Party", message: "Tonight at 8|bring hats" });
  assert.deepEqual(splitNotice("Only a subject"), { subject: "Only a subject", message: "" });
  const bucket = new Uint8Array([1, 7, 0x99, 0x99, 0x99, 0x99, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, 1, ...b("Hat").slice(0, 3), 0]);
  assert.deepEqual(parseNoticeBucket(bucket), { hasAttachment: true, assetType: 7, groupId: GROUP, itemName: "Hat" });
  assert.equal(parseNoticeBucket(new Uint8Array(1)).hasAttachment, false);
});

test("the profile is asked for and read in full", async () => {
  const { groups, sent, reply } = fakeAgent();
  const p = groups.profile(GROUP);
  assert.equal(sent[0].name, "GroupProfileRequest");
  assert.equal(sent[0].blocks.GroupData.GroupID, GROUP);
  reply("GroupProfileReply", {
    AgentData: [{ AgentID: ME }],
    GroupData: [{ GroupID: GROUP, Name: b("Builders"), Charter: b("We build."), ShowInList: true, MemberTitle: b("Member"), PowersMask: 3n, InsigniaID: NULL, FounderID: BOB, MembershipFee: 10, OpenEnrollment: true, Money: 0, GroupMembershipCount: 42, GroupRolesCount: 3, AllowPublish: false, MaturePublish: true, OwnerRole: "0wner000-0000-4000-8000-000000000000" }],
  });
  const g = await p;
  assert.equal(g.name, "Builders");
  assert.equal(g.charter, "We build.");
  assert.equal(g.members, 42);
  assert.equal(g.fee, 10);
  assert.equal(g.open, true);
  assert.equal(g.mature, true);
  assert.equal(g.founder, BOB);
});

test("members are gathered over several packets until the count is reached", async () => {
  const { groups, sent, reply } = fakeAgent();
  const p = groups.members(GROUP);
  const rid = sent[0].blocks.GroupData.RequestID;
  assert.equal(sent[0].name, "GroupMembersRequest");
  const member = (id, title, online) => ({ AgentID: id, Contribution: 0, OnlineStatus: b(online), AgentPowers: 0n, Title: b(title), IsOwner: id === BOB });
  reply("GroupMembersReply", { AgentData: [{ AgentID: ME }], GroupData: [{ GroupID: GROUP, RequestID: rid, MemberCount: 2 }], MemberData: [member(BOB, "Boss", "Online")] });
  reply("GroupMembersReply", { AgentData: [{ AgentID: ME }], GroupData: [{ GroupID: GROUP, RequestID: "another-request" , MemberCount: 9 }], MemberData: [member(ME, "x", "y")] });
  reply("GroupMembersReply", { AgentData: [{ AgentID: ME }], GroupData: [{ GroupID: GROUP, RequestID: rid, MemberCount: 2 }], MemberData: [member(ME, "Member", "12/01/2026")] });
  const members = await p;
  assert.deepEqual(members.map((m) => [m.id, m.title, m.online, m.owner]), [[BOB, "Boss", "Online", true], [ME, "Member", "12/01/2026", false]]);
});

test("roles and role members come with their request id", async () => {
  const { groups, sent, reply } = fakeAgent();
  const roles = groups.roles(GROUP);
  const rid = sent[0].blocks.GroupData.RequestID;
  reply("GroupRoleDataReply", {
    AgentData: [{ AgentID: ME }],
    GroupData: [{ GroupID: GROUP, RequestID: rid, RoleCount: 1 }],
    RoleData: [{ RoleID: NULL, Name: b("Everyone"), Title: b("Member"), Description: b(""), Powers: GP.SESSION_JOIN, Members: 42 }],
  });
  assert.deepEqual((await roles).map((r) => [r.name, r.members, r.powers]), [["Everyone", 42, GP.SESSION_JOIN]]);
  const pairs = groups.roleMembers(GROUP);
  const rid2 = sent[1].blocks.GroupData.RequestID;
  reply("GroupRoleMembersReply", { AgentData: [{ AgentID: ME, GroupID: GROUP, RequestID: rid2, TotalPairs: 1 }], MemberData: [{ RoleID: NULL, MemberID: BOB }] });
  assert.deepEqual(await pairs, [{ role: NULL, member: BOB }]);
});

test("joining and leaving wait for the answer and ask for the group list again", async () => {
  const { groups, sent, reply } = fakeAgent();
  const join = groups.join(GROUP);
  reply("JoinGroupReply", { AgentData: [{ AgentID: ME }], GroupData: [{ GroupID: GROUP, Success: true }] });
  assert.equal(await join, true);
  assert.deepEqual(sent.map((m) => m.name), ["JoinGroupRequest", "AgentDataUpdateRequest"]);
  const leave = groups.leave(GROUP);
  reply("LeaveGroupReply", { AgentData: [{ AgentID: ME }], GroupData: [{ GroupID: GROUP, Success: false }] });
  assert.equal(await leave, false);
});

test("invitations, ejections, roles, notices and settings are sent as the desktop viewer sends them", () => {
  const { groups, sent, ims } = fakeAgent();
  groups.invite(GROUP, [BOB], NULL);
  assert.deepEqual(sent.at(-1).blocks.InviteData, [{ InviteeID: BOB, RoleID: NULL }]);
  groups.changeRoles(GROUP, [{ role: NULL, member: BOB, add: true }, { role: NULL, member: ME, add: false }]);
  assert.deepEqual(sent.at(-1).blocks.RoleChange.map((c) => c.Change), [0, 1]);
  assert.equal(sent.at(-1).blocks.AgentData.GroupID, GROUP);
  groups.updateRoles(GROUP, [{ name: "Greeters", title: "Greeter", description: "", powers: GP.MEMBER_INVITE, type: ROLE_UPDATE.CREATE }]);
  const r = sent.at(-1).blocks.RoleData[0];
  assert.equal(bytesToString(r.Name), "Greeters");
  assert.equal(r.Powers, GP.MEMBER_INVITE);
  assert.equal(r.UpdateType, 4);
  groups.setPrefs(GROUP, { acceptNotices: false, listInProfile: true });
  assert.deepEqual(sent.at(-1).blocks.Data, { GroupID: GROUP, AcceptNotices: false });
  groups.sendNotice(GROUP, "Party", "Tonight");
  assert.deepEqual(ims.at(-1), { to: GROUP, text: "Party|Tonight", dialog: 32, sessionId: NULL, force: true });
  groups.answerInvite({ fromId: GROUP, sessionId: "tttttttt-0000-4000-8000-000000000001" }, false);
  assert.equal(ims.at(-1).dialog, 36);
  groups.startChat(GROUP);
  assert.equal(ims.at(-1).dialog, 15);
  assert.equal(ims.at(-1).sessionId, GROUP);
});

test("past notices are listed newest first, and one is read through its IM", async () => {
  const { agent, groups, reply } = fakeAgent();
  const list = groups.notices(GROUP);
  reply("GroupNoticesListReply", {
    AgentData: [{ AgentID: ME, GroupID: GROUP }],
    Data: [
      { NoticeID: NULL, Timestamp: 0, FromName: b(""), Subject: b(""), HasAttachment: false, AssetType: 0 },
      { NoticeID: "n1000000-0000-4000-8000-000000000001", Timestamp: 100, FromName: b("Bob"), Subject: b("Old"), HasAttachment: false, AssetType: 0 },
      { NoticeID: "n2000000-0000-4000-8000-000000000002", Timestamp: 200, FromName: b("Bob"), Subject: b("New"), HasAttachment: true, AssetType: 7 },
    ],
  });
  const notices = await list;
  assert.deepEqual(notices.map((n) => n.subject), ["New", "Old"]);
  const one = groups.notice("n2000000-0000-4000-8000-000000000002");
  agent.emit("group-notice", { requested: true, noticeId: "n2000000-0000-4000-8000-000000000002", subject: "New", message: "Hello", from: "Bob" });
  assert.equal((await one).message, "Hello");
});

test("the account's abilities in a group come from its group list", () => {
  const { agent, groups } = fakeAgent();
  agent.groups = [{ id: GROUP, name: "Builders", powers: GP.MEMBER_INVITE | GP.NOTICES_SEND }];
  assert.equal(groups.isMember(GROUP), true);
  assert.equal(groups.can(GROUP, GP.NOTICES_SEND), true);
  assert.equal(groups.can(GROUP, GP.MEMBER_EJECT), false);
  assert.equal(groups.can(BOB, GP.NOTICES_SEND), false);
});

test("joining a group does not change the active group: the one before is put back", () => {
  const { agent, groups, sent } = fakeAgent();
  const OLD = "99999999-0000-4000-8000-000000000009";
  const active = (id) => ((agent.activeGroup = { id }), agent.emit("active-group", agent.activeGroup));
  const activations = () => sent.filter((m) => m.name === "ActivateGroup").map((m) => m.id);
  active(OLD);
  groups.join(GROUP).catch(() => {}); // no reply comes in this test
  active(OLD); // an unrelated report changes nothing
  assert.deepEqual(activations(), []);
  active(GROUP); // the grid switched to the joined group
  assert.deepEqual(activations(), [OLD]);
  active(OLD);
  active(GROUP); // later, from somewhere else: left alone
  assert.deepEqual(activations(), [OLD]);
  // no group before: none after
  active(NULL);
  groups.answerInvite({ fromId: GROUP, sessionId: NULL }, true);
  active(GROUP);
  assert.deepEqual(activations(), [OLD, NULL]);
  // a choice made meanwhile stands
  active(OLD);
  groups.join(GROUP).catch(() => {}); // no reply comes in this test
  groups.activate(GROUP);
  active(GROUP);
  assert.deepEqual(activations(), [OLD, NULL, GROUP]);
});
