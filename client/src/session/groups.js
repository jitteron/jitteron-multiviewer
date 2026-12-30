// Groups: the account's groups and everything about one group, as the desktop
// viewer's group window has it: profile, members, roles and their abilities,
// titles, notices, the account's own settings in the group, and the actions
// (join, leave, invite, eject, roles, notices, create).
//
// The agent passes the group replies on as "group" (name, blocks), the list of
// the account's groups as "groups", and requested notices as "group-notice".
import { stringToBytes, bytesToString } from "../net/codec.js";
import { randomUUID, NULL_UUID } from "../net/uuid.js";

/** Group abilities (powers), as the desktop viewer names and groups them. */
export const GP = {
  MEMBER_INVITE: 1n << 1n,
  MEMBER_EJECT: 1n << 2n,
  MEMBER_OPTIONS: 1n << 3n,
  ROLE_CREATE: 1n << 4n,
  ROLE_DELETE: 1n << 5n,
  ROLE_PROPERTIES: 1n << 6n,
  ROLE_ASSIGN_MEMBER_LIMITED: 1n << 7n,
  ROLE_ASSIGN_MEMBER: 1n << 8n,
  ROLE_REMOVE_MEMBER: 1n << 9n,
  ROLE_CHANGE_ACTIONS: 1n << 10n,
  GROUP_CHANGE_IDENTITY: 1n << 11n,
  LAND_DEED: 1n << 12n,
  LAND_RELEASE: 1n << 13n,
  LAND_SET_SALE_INFO: 1n << 14n,
  LAND_DIVIDE_JOIN: 1n << 15n,
  SESSION_JOIN: 1n << 16n,
  LAND_FIND_PLACES: 1n << 17n,
  LAND_CHANGE_IDENTITY: 1n << 18n,
  LAND_SET_LANDING_POINT: 1n << 19n,
  LAND_CHANGE_MEDIA: 1n << 20n,
  LAND_EDIT: 1n << 21n,
  LAND_OPTIONS: 1n << 22n,
  LAND_ALLOW_EDIT_LAND: 1n << 23n,
  LAND_ALLOW_FLY: 1n << 24n,
  LAND_ALLOW_CREATE: 1n << 25n,
  LAND_ALLOW_LANDMARK: 1n << 26n,
  SESSION_VOICE: 1n << 27n,
  LAND_ALLOW_SET_HOME: 1n << 28n,
  LAND_MANAGE_ALLOWED: 1n << 29n,
  LAND_MANAGE_BANNED: 1n << 30n,
  LAND_MANAGE_PASSES: 1n << 31n,
  LAND_ADMIN: 1n << 32n,
  LAND_RETURN_GROUP_SET: 1n << 33n,
  LAND_RETURN_NON_GROUP: 1n << 34n,
  LAND_GARDENING: 1n << 35n,
  OBJECT_DEED: 1n << 36n,
  SESSION_MODERATOR: 1n << 37n,
  OBJECT_MANIPULATE: 1n << 38n,
  OBJECT_SET_SALE: 1n << 39n,
  ACCOUNTING_ACCOUNTABLE: 1n << 40n,
  LAND_ALLOW_HOLD_EVENT: 1n << 41n,
  NOTICES_SEND: 1n << 42n,
  NOTICES_RECEIVE: 1n << 43n,
  PROPOSAL_START: 1n << 44n,
  PROPOSAL_VOTE: 1n << 45n,
  MEMBER_VISIBLE_IN_DIR: 1n << 47n,
  LAND_RETURN_GROUP_OWNED: 1n << 48n,
  EXPERIENCE_ADMIN: 1n << 49n,
  EXPERIENCE_CREATOR: 1n << 50n,
  GROUP_BAN_ACCESS: 1n << 51n,
  LAND_ALLOW_ENVIRONMENT: 1n << 53n,
};

/** The abilities in the roles editor: [category, [[power, label], …]]. */
export const ABILITIES = [
  ["Membership", [
    [GP.MEMBER_INVITE, "Invite people to this group"],
    [GP.MEMBER_EJECT, "Eject members from this group"],
    [GP.MEMBER_OPTIONS, "Toggle 'Open enrollment' and change the sign-up fee"],
    [GP.MEMBER_VISIBLE_IN_DIR, "Be visible in the member list"],
    [GP.GROUP_BAN_ACCESS, "Manage the group ban list"],
  ]],
  ["Roles", [
    [GP.ROLE_CREATE, "Create new roles"],
    [GP.ROLE_DELETE, "Delete roles"],
    [GP.ROLE_PROPERTIES, "Change role names, titles, descriptions and whether they are public"],
    [GP.ROLE_ASSIGN_MEMBER_LIMITED, "Assign members to the assigner's own roles"],
    [GP.ROLE_ASSIGN_MEMBER, "Assign members to any role"],
    [GP.ROLE_REMOVE_MEMBER, "Remove members from roles"],
    [GP.ROLE_CHANGE_ACTIONS, "Assign and remove abilities"],
  ]],
  ["Group identity", [
    [GP.GROUP_CHANGE_IDENTITY, "Change the charter, insignia and 'Show in search'"],
  ]],
  ["Parcel management", [
    [GP.LAND_DEED, "Deed land and buy land for the group"],
    [GP.LAND_RELEASE, "Abandon land to the Governor"],
    [GP.LAND_SET_SALE_INFO, "Set land for sale"],
    [GP.LAND_DIVIDE_JOIN, "Subdivide and join parcels"],
  ]],
  ["Parcel identity", [
    [GP.LAND_FIND_PLACES, "Toggle 'Show place in search' and set the category"],
    [GP.LAND_CHANGE_IDENTITY, "Change parcel name, description and 'Show place in search'"],
    [GP.LAND_SET_LANDING_POINT, "Set the landing point and teleport routing"],
  ]],
  ["Parcel settings", [
    [GP.LAND_CHANGE_MEDIA, "Change music and media settings"],
    [GP.LAND_EDIT, "Toggle 'Edit terrain'"],
    [GP.LAND_OPTIONS, "Toggle parcel options (safe, fly, create, scripts…)"],
    [GP.LAND_ALLOW_ENVIRONMENT, "Change the parcel environment"],
  ]],
  ["Parcel powers", [
    [GP.LAND_ALLOW_EDIT_LAND, "Always allow 'Edit terrain'"],
    [GP.LAND_ALLOW_FLY, "Always allow 'Fly'"],
    [GP.LAND_ALLOW_CREATE, "Always allow 'Create objects'"],
    [GP.LAND_ALLOW_LANDMARK, "Always allow 'Create landmark'"],
    [GP.LAND_ALLOW_SET_HOME, "Allow 'Set home to here' on group land"],
    [GP.LAND_ALLOW_HOLD_EVENT, "Allow event hosting on group land"],
  ]],
  ["Parcel access", [
    [GP.LAND_MANAGE_ALLOWED, "Manage the parcel access lists"],
    [GP.LAND_MANAGE_BANNED, "Manage the parcel ban lists"],
    [GP.LAND_MANAGE_PASSES, "Change parcel 'Sell passes to' settings"],
    [GP.LAND_ADMIN, "Eject and freeze residents on parcels"],
  ]],
  ["Parcel content", [
    [GP.LAND_RETURN_GROUP_OWNED, "Return objects owned by the group"],
    [GP.LAND_RETURN_GROUP_SET, "Return objects set to the group"],
    [GP.LAND_RETURN_NON_GROUP, "Return non-group objects"],
    [GP.LAND_GARDENING, "Landscape with Linden plants"],
  ]],
  ["Object management", [
    [GP.OBJECT_DEED, "Deed objects to the group"],
    [GP.OBJECT_MANIPULATE, "Manipulate (move, copy, modify) group-owned objects"],
    [GP.OBJECT_SET_SALE, "Set group-owned objects for sale"],
  ]],
  ["Accounting", [
    [GP.ACCOUNTING_ACCOUNTABLE, "Pay group liabilities and receive group dividends"],
  ]],
  ["Notices", [
    [GP.NOTICES_SEND, "Send notices"],
    [GP.NOTICES_RECEIVE, "Receive notices and view past notices"],
  ]],
  ["Proposals", [
    [GP.PROPOSAL_START, "Create proposals"],
    [GP.PROPOSAL_VOTE, "Vote on proposals"],
  ]],
  ["Chat", [
    [GP.SESSION_JOIN, "Join group chat"],
    [GP.SESSION_VOICE, "Join group voice chat"],
    [GP.SESSION_MODERATOR, "Moderate group chat"],
  ]],
  ["Experiences", [
    [GP.EXPERIENCE_ADMIN, "Manage group experiences"],
    [GP.EXPERIENCE_CREATOR, "Contribute to group experiences"],
  ]],
];

/** GroupRoleUpdate's UpdateType. */
export const ROLE_UPDATE = { NONE: 0, DATA: 1, POWERS: 2, ALL: 3, CREATE: 4, DELETE: 5 };

/** Powers as a BigInt, from a UDP U64, a number, or the event queue's 8 big-endian bytes. */
export function toPowers(v) {
  if (typeof v === "bigint") return v;
  if (v instanceof Uint8Array) {
    let p = 0n;
    for (const byte of v) p = (p << 8n) | BigInt(byte);
    return p;
  }
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^[0-9]+$/.test(v)) return BigInt(v);
  return 0n;
}

const str = (v) => (typeof v === "string" ? v : bytesToString(v));
/** A notice's text arrives as "subject|message". */
export function splitNotice(text) {
  const i = text.indexOf("|");
  return i < 0 ? { subject: text, message: "" } : { subject: text.slice(0, i), message: text.slice(i + 1) };
}

/**
 * A group notice's binary bucket: has-inventory, asset type, the group id and
 * the attachment's name.
 */
export function parseNoticeBucket(bucket) {
  const b = bucket instanceof Uint8Array ? bucket : new Uint8Array(0);
  if (b.length < 18) return { hasAttachment: false, assetType: 0, groupId: NULL_UUID, itemName: "" };
  const hex = [...b.subarray(2, 18)].map((x) => x.toString(16).padStart(2, "0")).join("");
  const groupId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  let end = b.length;
  while (end > 18 && b[end - 1] === 0) end--;
  return { hasAttachment: !!b[0], assetType: b[1], groupId, itemName: bytesToString(b.subarray(18, end)) };
}

export class Groups {
  constructor(agent) {
    this.agent = agent;
    this.requests = new Map(); // request id -> gathering reply
    this.waiters = new Map(); // "kind:id" -> [resolve]
    this.noticeWaiters = new Map(); // notice id -> resolve
    agent.on("group", (name, b) => this.onReply(name, b));
    // The grid makes a group the active one when the account joins or creates
    // it. Nobody chose that, so the one that was active is put back.
    this.keep = null; // { prev, id (null: any group), until }
    agent.on("active-group", (g) => {
      const k = this.keep;
      if (!k || !g) return;
      if (Date.now() > k.until) return void (this.keep = null);
      if (g.id === k.prev || g.id === NULL_UUID || (k.id && g.id !== k.id)) return;
      this.keep = null;
      this.agent.activateGroup(k.prev);
    });
    agent.on("group-notice", (n) => {
      if (!n.requested) return;
      const w = this.noticeWaiters.get(n.noticeId) || [...this.noticeWaiters.values()][0];
      if (!w) return;
      for (const [k, v] of this.noticeWaiters) if (v === w) this.noticeWaiters.delete(k);
      w(n);
    });
  }

  ad() {
    return { AgentID: this.agent.agentId, SessionID: this.agent.sessionId };
  }

  send(name, blocks) {
    const c = this.agent.region?.circuit;
    if (!c) throw new Error("Not connected to a region");
    c.send(name, blocks, true);
  }

  /** The account's groups (from AgentGroupDataUpdate): [{ id, name, insignia, powers, acceptNotices, contribution, listInProfile }]. */
  get mine() {
    return this.agent.groups || [];
  }

  isMember(id) {
    return this.mine.some((g) => g.id === id);
  }

  /** The account's own abilities in a group (0n when not a member). */
  powersIn(id) {
    return this.mine.find((g) => g.id === id)?.powers ?? 0n;
  }

  can(id, power) {
    return (this.powersIn(id) & power) !== 0n;
  }

  // ---- one-answer replies ---------------------------------------------------------------
  wait(key, send, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(key) || [];
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const l = this.waiters.get(key);
        if (l) this.waiters.set(key, l.filter((e) => e !== entry));
        reject(new Error("No answer from the grid"));
      }, timeout);
      list.push(entry);
      this.waiters.set(key, list);
      try {
        send();
      } catch (e) {
        clearTimeout(entry.timer);
        this.waiters.set(key, (this.waiters.get(key) || []).filter((x) => x !== entry));
        reject(e);
      }
    });
  }

  settle(key, value) {
    const list = this.waiters.get(key);
    if (!list?.length) return;
    this.waiters.delete(key);
    for (const e of list) {
      clearTimeout(e.timer);
      e.resolve(value);
    }
  }

  // ---- replies that come in several packets -------------------------------------------------
  /** Gather rows under a fresh request id until `total` arrive, or the packets stop. */
  gather(send, { timeout = 15000, quiet = 1500 } = {}) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const r = { rows: [], total: -1, timer: null, done: null };
      const finish = (ok) => {
        clearTimeout(r.timer);
        this.requests.delete(id);
        ok ? resolve(r.rows) : reject(new Error("No answer from the grid"));
      };
      r.done = () => finish(true);
      r.bump = () => {
        clearTimeout(r.timer);
        if (r.total >= 0 && r.rows.length >= r.total) return finish(true);
        r.timer = setTimeout(() => finish(true), quiet);
      };
      r.timer = setTimeout(() => finish(r.rows.length > 0), timeout);
      this.requests.set(id, r);
      try {
        send(id);
      } catch (e) {
        clearTimeout(r.timer);
        this.requests.delete(id);
        reject(e);
      }
    });
  }

  onReply(name, b) {
    switch (name) {
      case "GroupProfileReply": {
        const d = b.GroupData[0];
        this.settle(`profile:${d.GroupID}`, {
          id: d.GroupID,
          name: str(d.Name),
          charter: str(d.Charter),
          showInList: !!d.ShowInList,
          memberTitle: str(d.MemberTitle),
          powers: toPowers(d.PowersMask),
          insignia: d.InsigniaID,
          founder: d.FounderID,
          fee: Number(d.MembershipFee) || 0,
          open: !!d.OpenEnrollment,
          money: Number(d.Money) || 0,
          members: Number(d.GroupMembershipCount) || 0,
          roles: Number(d.GroupRolesCount) || 0,
          allowPublish: !!d.AllowPublish,
          mature: !!d.MaturePublish,
          ownerRole: d.OwnerRole,
        });
        return;
      }
      case "GroupMembersReply": {
        const g = b.GroupData[0];
        const r = this.requests.get(g.RequestID);
        if (!r) return;
        r.total = Number(g.MemberCount);
        for (const m of b.MemberData || []) {
          if (!m.AgentID || m.AgentID === NULL_UUID) continue;
          r.rows.push({ id: m.AgentID, contribution: Number(m.Contribution) || 0, online: str(m.OnlineStatus), powers: toPowers(m.AgentPowers), title: str(m.Title), owner: !!m.IsOwner });
        }
        r.bump();
        return;
      }
      case "GroupRoleDataReply": {
        const g = b.GroupData[0];
        const r = this.requests.get(g.RequestID);
        if (!r) return;
        r.total = Number(g.RoleCount);
        for (const x of b.RoleData || []) {
          if (!x.RoleID) continue;
          r.rows.push({ id: x.RoleID, name: str(x.Name), title: str(x.Title), description: str(x.Description), powers: toPowers(x.Powers), members: Number(x.Members) || 0 });
        }
        r.bump();
        return;
      }
      case "GroupRoleMembersReply": {
        const a = b.AgentData[0];
        const r = this.requests.get(a.RequestID);
        if (!r) return;
        r.total = Number(a.TotalPairs);
        for (const x of b.MemberData || []) if (x.RoleID && x.MemberID) r.rows.push({ role: x.RoleID, member: x.MemberID });
        r.bump();
        return;
      }
      case "GroupTitlesReply": {
        const a = b.AgentData[0];
        const r = this.requests.get(a.RequestID);
        if (!r) return;
        for (const x of b.GroupData || []) r.rows.push({ role: x.RoleID, title: str(x.Title), selected: !!x.Selected });
        r.bump();
        return;
      }
      case "GroupNoticesListReply": {
        const gid = b.AgentData[0].GroupID;
        const r = this.requests.get(`notices:${gid}`);
        if (!r) return;
        for (const x of b.Data || []) {
          if (!x.NoticeID || x.NoticeID === NULL_UUID) continue;
          r.rows.push({ id: x.NoticeID, time: Number(x.Timestamp) || 0, from: str(x.FromName), subject: str(x.Subject), hasAttachment: !!x.HasAttachment, assetType: Number(x.AssetType) || 0 });
        }
        r.bump();
        return;
      }
      case "JoinGroupReply":
      case "LeaveGroupReply": {
        const d = b.GroupData[0];
        this.settle(`${name === "JoinGroupReply" ? "join" : "leave"}:${d.GroupID}`, !!d.Success);
        if (d.Success) this.refresh();
        return;
      }
      case "EjectGroupMemberReply":
        this.settle(`eject:${b.GroupData[0].GroupID}`, !!b.EjectData?.[0]?.Success);
        return;
      case "CreateGroupReply": {
        const d = b.ReplyData[0];
        this.settle("create", { ok: !!d.Success, id: d.GroupID, message: str(d.Message) });
        if (d.Success) this.refresh();
        return;
      }
    }
  }

  /** Ask the simulator for the account's group list again (it answers with AgentGroupDataUpdate). */
  refresh() {
    try {
      this.send("AgentDataUpdateRequest", { AgentData: this.ad() });
    } catch {}
  }

  // ---- reading ------------------------------------------------------------------------------
  profile(id) {
    return this.wait(`profile:${id}`, () => this.send("GroupProfileRequest", { AgentData: this.ad(), GroupData: { GroupID: id } }));
  }

  members(id) {
    return this.gather((rid) => this.send("GroupMembersRequest", { AgentData: this.ad(), GroupData: { GroupID: id, RequestID: rid } }));
  }

  roles(id) {
    return this.gather((rid) => this.send("GroupRoleDataRequest", { AgentData: this.ad(), GroupData: { GroupID: id, RequestID: rid } }));
  }

  roleMembers(id) {
    return this.gather((rid) => this.send("GroupRoleMembersRequest", { AgentData: this.ad(), GroupData: { GroupID: id, RequestID: rid } }));
  }

  titles(id) {
    return this.gather((rid) => this.send("GroupTitlesRequest", { AgentData: { ...this.ad(), GroupID: id, RequestID: rid } }), { quiet: 800 });
  }

  /** Past notices, newest first. */
  notices(id) {
    return new Promise((resolve, reject) => {
      const key = `notices:${id}`;
      const r = { rows: [], total: -1, timer: null };
      const finish = () => {
        clearTimeout(r.timer);
        this.requests.delete(key);
        resolve(r.rows.sort((a, b) => b.time - a.time));
      };
      r.bump = () => {
        clearTimeout(r.timer);
        r.timer = setTimeout(finish, 1200);
      };
      r.timer = setTimeout(finish, 8000); // a group without notices may not answer at all
      this.requests.get(key)?.bump?.();
      this.requests.set(key, r);
      try {
        this.send("GroupNoticesListRequest", { AgentData: this.ad(), Data: { GroupID: id } });
      } catch (e) {
        clearTimeout(r.timer);
        this.requests.delete(key);
        reject(e);
      }
    });
  }

  /** One past notice in full: { subject, message, from, hasAttachment, itemName }. */
  notice(noticeId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.noticeWaiters.delete(noticeId);
        reject(new Error("No answer from the grid"));
      }, 10000);
      this.noticeWaiters.set(noticeId, (n) => {
        clearTimeout(timer);
        resolve(n);
      });
      try {
        this.send("GroupNoticeRequest", { AgentData: this.ad(), Data: { GroupNoticeID: noticeId } });
      } catch (e) {
        clearTimeout(timer);
        this.noticeWaiters.delete(noticeId);
        reject(e);
      }
    });
  }

  // ---- the account's own settings in a group ----------------------------------------------------
  activate(id) {
    this.keep = null; // a choice: nothing is put back after it
    this.agent.activateGroup(id || NULL_UUID);
  }

  /** Before joining `id` (null: a group being created): remember the active group, to put it back if the grid switches. */
  keepActive(id = null) {
    const now = this.agent.activeGroup;
    if (now) this.keep = { prev: now.id || NULL_UUID, id, until: Date.now() + 20_000 };
  }

  setTitle(id, roleId) {
    this.send("GroupTitleUpdate", { AgentData: { ...this.ad(), GroupID: id, TitleRoleID: roleId } });
  }

  setPrefs(id, { acceptNotices, listInProfile }) {
    this.send("SetGroupAcceptNotices", { AgentData: this.ad(), Data: { GroupID: id, AcceptNotices: !!acceptNotices }, NewData: { ListInProfile: !!listInProfile } });
    const g = this.mine.find((x) => x.id === id);
    if (g) Object.assign(g, { acceptNotices: !!acceptNotices, listInProfile: !!listInProfile });
  }

  setContribution(id, m2) {
    this.send("SetGroupContribution", { AgentData: this.ad(), Data: { GroupID: id, Contribution: Math.max(0, Math.round(m2) || 0) } });
  }

  // ---- membership ------------------------------------------------------------------------------
  join(id) {
    this.keepActive(id);
    return this.wait(`join:${id}`, () => this.send("JoinGroupRequest", { AgentData: this.ad(), GroupData: { GroupID: id } }));
  }

  leave(id) {
    return this.wait(`leave:${id}`, () => this.send("LeaveGroupRequest", { AgentData: this.ad(), GroupData: { GroupID: id } }));
  }

  /** Invite people, each into a role (NULL_UUID: Everyone). */
  invite(id, people, roleId = NULL_UUID) {
    this.send("InviteGroupRequest", { AgentData: this.ad(), GroupData: { GroupID: id }, InviteData: people.map((p) => ({ InviteeID: p, RoleID: roleId })) });
  }

  eject(id, members) {
    return this.wait(`eject:${id}`, () => this.send("EjectGroupMemberRequest", { AgentData: this.ad(), GroupData: { GroupID: id }, EjectData: members.map((m) => ({ EjecteeID: m })) }));
  }

  /** The answer to a group invitation (IM dialog 35 accept / 36 decline). */
  answerInvite(im, accept) {
    this.agent.sendIM(im.fromId, "", { dialog: accept ? 35 : 36, sessionId: im.sessionId, force: true });
    if (accept) this.keepActive(im.fromId || null); // an invitation comes from the group's id
    if (accept) setTimeout(() => this.refresh(), 1500);
  }

  // ---- running the group ----------------------------------------------------------------------
  updateInfo(id, { charter, showInList, insignia, fee, open, allowPublish, mature }) {
    this.send("UpdateGroupInfo", {
      AgentData: this.ad(),
      GroupData: {
        GroupID: id,
        Charter: stringToBytes(charter || ""),
        ShowInList: !!showInList,
        InsigniaID: insignia || NULL_UUID,
        MembershipFee: Math.max(0, Math.round(fee) || 0),
        OpenEnrollment: !!open,
        AllowPublish: !!allowPublish,
        MaturePublish: !!mature,
      },
    });
  }

  /** Put members into roles or take them out: [{ role, member, add }]. */
  changeRoles(id, changes) {
    if (!changes.length) return;
    this.send("GroupRoleChanges", { AgentData: { ...this.ad(), GroupID: id }, RoleChange: changes.map((c) => ({ RoleID: c.role, MemberID: c.member, Change: c.add ? 0 : 1 })) });
  }

  /** Create, change or delete roles: [{ id, name, title, description, powers, type }] with type from ROLE_UPDATE. */
  updateRoles(id, roles) {
    if (!roles.length) return;
    this.send("GroupRoleUpdate", {
      AgentData: { ...this.ad(), GroupID: id },
      RoleData: roles.map((r) => ({
        RoleID: r.id || randomUUID(),
        Name: stringToBytes(r.name || ""),
        Description: stringToBytes(r.description || ""),
        Title: stringToBytes(r.title || ""),
        Powers: BigInt(r.powers ?? 0n),
        UpdateType: r.type,
      })),
    });
  }

  /** Send a notice to the group: the message is "subject|text". */
  sendNotice(id, subject, text) {
    this.agent.sendIM(id, `${subject}|${text}`, { dialog: 32, sessionId: NULL_UUID, force: true });
  }

  /** A new group (costs the grid's group creation fee). */
  create({ name, charter = "", showInList = true, insignia = NULL_UUID, fee = 0, open = false, allowPublish = false, mature = false }) {
    this.keepActive();
    return this.wait("create", () => this.send("CreateGroupRequest", {
      AgentData: this.ad(),
      GroupData: {
        Name: stringToBytes(name),
        Charter: stringToBytes(charter),
        ShowInList: !!showInList,
        InsigniaID: insignia,
        MembershipFee: Math.max(0, Math.round(fee) || 0),
        OpenEnrollment: !!open,
        AllowPublish: !!allowPublish,
        MaturePublish: !!mature,
      },
    }), 20000);
  }

  /** Start the group's chat session (IM dialog 15); its lines then come as a session. */
  startChat(id) {
    this.agent.sendIM(id, "", { dialog: 15, sessionId: id, force: true });
  }
}
