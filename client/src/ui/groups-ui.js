// Group window: one group in full, in the centre of the window, as the desktop
// viewer's group profile has it. General (insignia, charter, enrollment, the
// account's own title and settings), Members (who, their titles and roles;
// invite, eject, assign roles), Roles (titles, descriptions, members and
// abilities) and Notices (past notices and sending one). What can be changed
// follows the account's abilities in the group. It also makes new groups.
import { Floater, confirmBox } from "./floater.js";
import { textureBox } from "./texture-image.js";
import { NULL_UUID } from "../net/uuid.js";
import { GP, ABILITIES, ROLE_UPDATE } from "../session/groups.js";

const TABS = [
  ["general", "General"],
  ["members", "Members"],
  ["roles", "Roles"],
  ["notices", "Notices"],
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === "dataset") Object.assign(e.dataset, v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return e;
}
const button = (label, onclick, props = {}) => el("button", { type: "button", textContent: label, onclick, ...props });
const fmtDate = (secs) => (secs ? new Date(secs * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

/**
 * Join a group from anywhere (search, the group window). Asks first only when
 * joining costs money. `profile` saves the lookup when the caller has it.
 * Resolves to true when the account joined.
 */
export async function joinGroup(groups, id, name, toast, profile = null) {
  try {
    const p = profile || (await groups.profile(id));
    const n = p.name || name || "the group";
    if (!p.open) {
      toast("Group", `${n} is by invitation only`);
      return false;
    }
    if (p.fee && !(await confirmBox(`Joining ${n} costs L$${p.fee}. Join?`, { ok: "Join", danger: false }))) return false;
    const ok = await groups.join(id);
    toast("Group", ok ? `You joined ${n}` : `Could not join ${n}`);
    return ok;
  } catch (e) {
    toast("Group", e.message);
    return false;
  }
}

/**
 * Leave a group at once. Asks first only when getting back in costs money (the
 * group has a sign-up fee), or when the fee could not be looked up.
 * Resolves to true when the account left.
 */
export async function leaveGroup(groups, id, name, toast, profile = null) {
  let p = profile;
  if (!p) {
    try {
      p = await groups.profile(id);
    } catch {}
  }
  const n = p?.name || name || "this group";
  const ask = !p ? `Could not check whether joining ${n} again costs money. Leave it anyway?` : p.fee ? `Joining ${n} again costs L$${p.fee}. Leave it?` : "";
  if (ask && !(await confirmBox(ask, { ok: "Leave" }))) return false;
  try {
    const ok = await groups.leave(id);
    toast("Group", ok ? `You left ${n}` : `Could not leave ${n}`);
    return ok;
  } catch (e) {
    toast("Group", e.message);
    return false;
  }
}

export class GroupUI {
  /**
   * @param agent  the account's agent (scoped)
   * @param world  { assets } for the insignia
   * @param chat   { openIM(id), openGroupChat(id, name) }
   * @param toast  (title, text)
   * @param showProfile(id, name)  a person's profile
   */
  constructor({ agent, world, chat, toast, showProfile }) {
    this.agent = agent;
    this.groups = agent.groupMgr;
    this.world = world;
    this.chat = chat;
    this.toast = toast;
    this.showProfile = showProfile;
    this.f = new Floater("group", "Group", { width: 640, height: 640 });
    this.box = el("div", { className: "group-view" });
    this.f.body.append(this.box);
    this.f.el.querySelector(".close").onclick = () => this.close();
    this.titleSuffix = ""; // the account's name, after the group's in the title
    this.id = null;
    this.tab = "general";
    this.data = {}; // what has been loaded for the group on show
    this.gen = 0; // which group the answers coming in belong to
    agent.on("groups", () => this.id && this.f.open && this.refresh());
    agent.on("names", () => this.f.open && this.onNames());
    this.box.addEventListener("focusout", () => setTimeout(() => this.pending && !this.typing() && this.refresh(), 0));
  }

  /** Something in the window has the keyboard (a field being typed in). */
  typing() {
    const a = document.activeElement;
    return !!a && this.box.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox";
  }

  /** Redraw for news from the grid (answers, names), but not under the hands of someone typing. */
  refresh() {
    if (this.typing()) {
      this.pending = true;
      return;
    }
    this.pending = false;
    if (this.tab === "create") return;
    this.render();
  }

  close() {
    this.f.hide();
    this.id = null;
    this.gen++;
  }

  /** Show a group (from the Groups tab, a profile or search). */
  show(id, name = "") {
    this.id = id;
    this.name = name;
    this.gen++;
    this.data = {};
    this.selectedMember = null;
    this.selectedRole = null;
    this.openNotice = null;
    if (!this.groups.isMember(id) || this.tab === "create") this.tab = "general";
    this.f.show();
    this.render();
    this.load("profile");
  }

  /** The form for a new group. */
  showCreate() {
    this.id = null;
    this.gen++;
    this.tab = "create";
    this.f.show();
    this.renderCreate();
  }

  get member() {
    return !!this.id && this.groups.isMember(this.id);
  }

  can(power) {
    return this.member && this.groups.can(this.id, power);
  }

  /** Load one part of the group (profile, members, roles, roleMembers, titles, notices) once. */
  load(part, force = false) {
    if (!this.id) return Promise.resolve();
    if (this.data[part] && !force) return Promise.resolve(this.data[part]);
    const gen = this.gen;
    const key = `loading_${part}`;
    if (this.data[key] && !force) return this.data[key];
    const p = this.groups[part](this.id).then(
      (v) => {
        if (gen !== this.gen) return v;
        this.data[part] = v;
        if (part === "members") this.agent.requestNames(v.map((m) => m.id));
        this.data[key] = null;
        this.refresh();
        return v;
      },
      (e) => {
        if (gen !== this.gen) return;
        this.data[key] = null;
        this.data[`${part}Error`] = e.message;
        this.refresh();
      },
    );
    this.data[key] = p;
    return p;
  }

  onNames() {
    clearTimeout(this.namesTimer); // names come in bursts: one redraw after them
    this.namesTimer = setTimeout(() => this.f.open && this.refresh(), 250);
  }

  // ---- drawing ----------------------------------------------------------------------------
  render() {
    if (this.tab === "create") return this.renderCreate();
    const p = this.data.profile;
    const title = p?.name || this.name || "Group";
    this.f.el.querySelector(".floater-title h2").textContent = `Group: ${title}${this.titleSuffix}`;
    const keep = this.box.querySelector(".gv-body")?.scrollTop || 0;
    this.box.replaceChildren(this.head(), this.tabBar(), el("div", { className: "gv-body" }, this.body()));
    this.box.querySelector(".gv-body").scrollTop = keep;
  }

  renderHead() {
    const h = this.box.querySelector(".gv-head");
    if (h) h.replaceWith(this.head());
  }

  head() {
    const p = this.data.profile;
    const id = this.id;
    const active = this.agent.activeGroup?.id === id;
    const pic = textureBox(this.world?.assets, p?.insignia || (this.data.profileError ? NULL_UUID : undefined), { className: "gv-insignia", empty: "No insignia" });
    const facts = el("div", { className: "gv-facts small" });
    if (!p) facts.append(el("div", { className: "muted", textContent: this.data.profileError ? `Could not load the group: ${this.data.profileError}` : "Loading…" }));
    else {
      facts.append(
        el("div", {}, el("b", { textContent: "Founder: " }), this.personLink(p.founder)),
        el("div", { textContent: `${p.members} member${p.members === 1 ? "" : "s"} · ${p.roles} role${p.roles === 1 ? "" : "s"}` }),
        el("div", { textContent: p.open ? (p.fee ? `Open enrollment · joining costs L$${p.fee}` : "Open enrollment · free to join") : "By invitation only" }),
        el("div", { className: "muted", textContent: [p.showInList ? "Shown in search" : "Not in search", p.mature ? "Moderate content" : "General content"].join(" · ") }),
      );
    }
    const actions = el("div", { className: "row actions wrap gv-actions" });
    if (this.member) {
      actions.append(
        button("Group chat", () => this.chat.openGroupChat(id, p?.name || this.name)),
        button(active ? "Active group ✓" : "Make active", () => {
          // as it is now, not as it was when this was drawn
          this.groups.activate(this.agent.activeGroup?.id === id ? NULL_UUID : id);
          setTimeout(() => this.renderHead(), 800);
        }, { className: active ? "active" : "", title: "The active group's title shows over your head, and new objects are set to it" }),
        button("Leave group", () => this.leave(), { className: "danger" }),
      );
    } else if (p) {
      actions.append(button(p.open ? (p.fee ? `Join (L$${p.fee})` : "Join") : "Join", () => this.join(), { className: "primary", disabled: !p.open, title: p.open ? "" : "This group is by invitation only" }));
    }
    actions.append(button("Copy key", () => navigator.clipboard?.writeText(id).then(() => this.toast("Group", "Copied the group's key"), () => {})));
    const name = el("h3", { textContent: p?.name || this.name || "Group" });
    if (this.member) name.append(" ", el("span", { className: "chip", textContent: "Member" }));
    return el("div", { className: "gv-head" }, pic, el("div", { className: "gv-info" }, name, facts, actions));
  }

  personLink(id) {
    if (!id || id === NULL_UUID) return document.createTextNode("—");
    this.agent.requestNames([id]);
    return el("a", { href: "#", textContent: this.agent.nameOf(id), onclick: (e) => (e.preventDefault(), this.showProfile(id, this.agent.nameOf(id))) });
  }

  tabBar() {
    const bar = el("div", { className: "tabs gv-tabs", role: "tablist" });
    for (const [id, label] of TABS) {
      const memberOnly = id !== "general";
      if (memberOnly && !this.member) continue;
      bar.append(button(label, () => {
        this.tab = id;
        this.render();
      }, { className: `tab${this.tab === id ? " active" : ""}`, role: "tab", "aria-selected": String(this.tab === id) }));
    }
    return bar;
  }

  body() {
    switch (this.tab) {
      case "members": return this.membersTab();
      case "roles": return this.rolesTab();
      case "notices": return this.noticesTab();
      default: return this.generalTab();
    }
  }

  // ---- General -------------------------------------------------------------------------------
  generalTab() {
    const p = this.data.profile;
    if (!p) return el("p", { className: "muted", textContent: this.data.profileError || "Loading…" });
    const out = [];
    const canIdentity = this.can(GP.GROUP_CHANGE_IDENTITY);
    const canOptions = this.can(GP.MEMBER_OPTIONS);
    const charter = el("textarea", { className: "gv-charter", rows: 6, value: p.charter, readOnly: !canIdentity, placeholder: canIdentity ? "What the group is about" : "" });
    out.push(el("fieldset", {}, el("legend", { textContent: "Charter" }), canIdentity ? charter : el("p", { className: "about", textContent: p.charter || "No charter." })));

    if (canIdentity || canOptions) {
      const showInList = el("input", { type: "checkbox", checked: p.showInList, disabled: !canIdentity });
      const mature = el("input", { type: "checkbox", checked: p.mature, disabled: !canIdentity });
      const open = el("input", { type: "checkbox", checked: p.open, disabled: !canOptions });
      const fee = el("input", { type: "number", className: "sz-num", min: 0, step: 1, value: p.fee, disabled: !canOptions || !p.open });
      open.onchange = () => (fee.disabled = !open.checked);
      const saved = el("span", { className: "hint" });
      out.push(el("fieldset", {},
        el("legend", { textContent: "Group options" }),
        el("label", { className: "check" }, showInList, " Show in search"),
        el("label", { className: "check" }, mature, " Moderate content (mature)"),
        el("label", { className: "check" }, open, " Open enrollment: anyone can join"),
        el("div", { className: "fgrid" }, el("label", {}, "Sign-up fee", el("span", { className: "inline" }, fee, el("span", { className: "hint", textContent: "L$" })))),
        el("div", { className: "row actions" }, button("Save group options", () => {
          this.groups.updateInfo(this.id, { charter: charter.value, showInList: showInList.checked, insignia: p.insignia, fee: Number(fee.value) || 0, open: open.checked, allowPublish: p.allowPublish, mature: mature.checked });
          saved.textContent = "Saved";
          setTimeout(() => this.load("profile", true), 1200);
        }, { className: "primary" }), saved),
      ));
    }

    if (this.member) out.push(this.mySettings());
    return out;
  }

  /** The account's own title and settings in the group. */
  mySettings() {
    const g = this.groups.mine.find((x) => x.id === this.id) || {};
    const titles = this.data.titles;
    if (!titles && !this.data.loading_titles && !this.data.titlesError) this.load("titles");
    const title = el("select", { disabled: !titles?.length });
    for (const t of titles || []) title.append(el("option", { value: t.role, textContent: t.title || "(no title)", selected: t.selected }));
    if (!titles) title.append(el("option", { textContent: this.data.titlesError ? "Could not load titles" : "Loading…" }));
    title.onchange = () => {
      this.groups.setTitle(this.id, title.value);
      for (const t of titles) t.selected = t.role === title.value;
    };
    const notices = el("input", { type: "checkbox", checked: g.acceptNotices !== false });
    const inProfile = el("input", { type: "checkbox", checked: g.listInProfile !== false });
    const savePrefs = () => this.groups.setPrefs(this.id, { acceptNotices: notices.checked, listInProfile: inProfile.checked });
    notices.onchange = savePrefs;
    inProfile.onchange = savePrefs;
    const contribution = el("input", { type: "number", className: "sz-num", min: 0, step: 16, value: g.contribution || 0 });
    contribution.onchange = () => this.groups.setContribution(this.id, Number(contribution.value) || 0);
    return el("fieldset", {},
      el("legend", { textContent: "My settings in this group" }),
      el("div", { className: "fgrid" },
        el("label", {}, "My title", title),
        el("label", {}, "Land contribution", el("span", { className: "inline" }, contribution, el("span", { className: "hint", textContent: "m² of my land allowance" }))),
      ),
      el("label", { className: "check" }, notices, " Receive group notices"),
      el("label", { className: "check" }, inProfile, " Show this group in my profile"),
    );
  }

  // ---- Members -------------------------------------------------------------------------------
  membersTab() {
    const members = this.data.members;
    if (!members) {
      this.load("members");
      return el("p", { className: "muted", textContent: this.data.membersError ? `Could not load the members: ${this.data.membersError}` : "Loading members…" });
    }
    const out = [];
    // invite
    if (this.can(GP.MEMBER_INVITE)) out.push(this.inviteForm());
    // the list
    const filter = el("input", { type: "search", placeholder: "Filter by name or title", value: this.memberFilter || "" });
    const ul = el("ul", { className: "list gv-members" });
    const fill = () => {
      const q = filter.value.trim().toLowerCase();
      this.memberFilter = filter.value;
      const rows = members
        .map((m) => ({ ...m, name: this.agent.nameOf(m.id) }))
        .filter((m) => !q || m.name.toLowerCase().includes(q) || m.title.toLowerCase().includes(q))
        .sort((a, b) => (b.online === "Online") - (a.online === "Online") || b.owner - a.owner || a.name.localeCompare(b.name));
      ul.replaceChildren(...rows.slice(0, 500).map((m) => {
        const li = el("li", { tabIndex: 0, className: `person${this.selectedMember === m.id ? " sel" : ""}` },
          el("span", { className: `dot${m.online === "Online" ? " on" : ""}` }),
          el("span", { className: "name", textContent: m.name + (m.owner ? " ★" : "") , title: m.owner ? "Owner" : "" }),
          el("span", { className: "dist", textContent: m.title }),
          el("span", { className: "dist gv-when", textContent: m.online === "Online" ? "online" : m.online }),
        );
        li.onclick = () => {
          this.selectedMember = this.selectedMember === m.id ? null : m.id;
          this.render();
        };
        return li;
      }));
      if (!rows.length) ul.append(el("li", { className: "empty", textContent: "Nobody matches." }));
      if (rows.length > 500) ul.append(el("li", { className: "empty", textContent: `…and ${rows.length - 500} more: filter to find them.` }));
    };
    filter.oninput = fill;
    fill();
    out.push(el("div", { className: "row gv-filter" }, filter, el("span", { className: "hint", textContent: `${members.length} member${members.length === 1 ? "" : "s"}` })));
    out.push(ul);
    if (this.selectedMember) out.push(this.memberDetail(members.find((m) => m.id === this.selectedMember)));
    return out;
  }

  inviteForm() {
    const who = el("input", { className: "sz-name", spellcheck: false, placeholder: "Name or UUID" });
    const role = el("select", {});
    role.append(el("option", { value: NULL_UUID, textContent: "Everyone" }));
    for (const r of this.data.roles || []) if (r.id !== NULL_UUID) role.append(el("option", { value: r.id, textContent: r.name }));
    if (!this.data.roles) this.load("roles");
    const status = el("span", { className: "hint" });
    const go = async () => {
      const text = who.value.trim();
      if (!text) return;
      status.textContent = "Looking up…";
      try {
        const id = UUID_RE.test(text) ? text : await this.findPerson(text);
        if (!id) throw new Error(`Nobody called ${text} was found`);
        this.groups.invite(this.id, [id], role.value);
        status.textContent = `Invitation sent to ${this.agent.nameOf(id) || text}`;
        who.value = "";
      } catch (e) {
        status.textContent = e.message;
      }
    };
    who.onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), go());
    return el("fieldset", {},
      el("legend", { textContent: "Invite" }),
      el("div", { className: "row wrap gv-invite" }, who, el("label", { className: "inline" }, "as", role), button("Send invitation", go, { className: "primary" })),
      status,
    );
  }

  /** A person's id from their name, through people search. */
  findPerson(name) {
    return new Promise((resolve) => {
      const want = name.toLowerCase().replace(/\s+resident$/, "");
      let cancel = null;
      cancel = this.agent.directory.people(name, 0, (rows, done) => {
        const hit = rows.find((r) => r.name.toLowerCase() === want);
        if (hit || done) {
          cancel?.();
          resolve(hit?.id || (rows.length === 1 ? rows[0].id : null));
        }
      });
    });
  }

  memberDetail(m) {
    if (!m) return null;
    const name = this.agent.nameOf(m.id);
    const roles = this.data.roles;
    const pairs = this.data.roleMembers;
    if (!roles) this.load("roles");
    if (!pairs) this.load("roleMembers");
    const mine = new Set((pairs || []).filter((x) => x.member === m.id).map((x) => x.role));
    const myRoles = new Set((pairs || []).filter((x) => x.member === this.agent.agentId).map((x) => x.role));
    const canAssignAny = this.can(GP.ROLE_ASSIGN_MEMBER);
    const canAssignOwn = this.can(GP.ROLE_ASSIGN_MEMBER_LIMITED);
    const canRemove = this.can(GP.ROLE_REMOVE_MEMBER);
    const roleList = el("div", { className: "checks" });
    for (const r of roles || []) {
      if (r.id === NULL_UUID) continue; // Everyone: every member has it
      const has = mine.has(r.id);
      const box = el("input", { type: "checkbox", checked: has });
      box.disabled = has ? !canRemove || (r.id === this.data.profile?.ownerRole) : !(canAssignAny || (canAssignOwn && myRoles.has(r.id)));
      box.onchange = () => {
        this.groups.changeRoles(this.id, [{ role: r.id, member: m.id, add: box.checked }]);
        const now = this.data.roleMembers || [];
        this.data.roleMembers = box.checked ? [...now, { role: r.id, member: m.id }] : now.filter((x) => !(x.role === r.id && x.member === m.id));
      };
      roleList.append(el("label", { className: "check", title: r.description }, box, ` ${r.name}`));
    }
    const actions = el("div", { className: "row actions wrap" },
      button("Profile", () => this.showProfile(m.id, name)),
      button("IM", () => this.chat.openIM(m.id, name)),
    );
    if (this.can(GP.MEMBER_EJECT) && m.id !== this.agent.agentId && !m.owner) {
      actions.append(button("Eject from group", async () => {
        if (!(await confirmBox(`Eject ${name} from the group?`, { ok: "Eject" }))) return;
        try {
          const ok = await this.groups.eject(this.id, [m.id]);
          this.toast("Group", ok ? `${name} was ejected` : `${name} could not be ejected`);
          this.selectedMember = null;
          this.load("members", true);
          this.load("roleMembers", true);
        } catch (e) {
          this.toast("Group", e.message);
        }
      }, { className: "danger" }));
    }
    return el("fieldset", { className: "gv-detail" },
      el("legend", { textContent: name }),
      el("p", { className: "small", textContent: [m.title && `Title: ${m.title}`, m.online === "Online" ? "Online now" : m.online && `Last online ${m.online}`, m.contribution ? `Contributes ${m.contribution} m²` : ""].filter(Boolean).join(" · ") }),
      el("h4", { textContent: "Roles" }),
      roles ? roleList : el("p", { className: "muted small", textContent: "Loading roles…" }),
      actions,
    );
  }

  // ---- Roles -----------------------------------------------------------------------------------
  rolesTab() {
    const roles = this.data.roles;
    if (!roles) {
      this.load("roles");
      return el("p", { className: "muted", textContent: this.data.rolesError ? `Could not load the roles: ${this.data.rolesError}` : "Loading roles…" });
    }
    if (!this.data.roleMembers) this.load("roleMembers");
    const ul = el("ul", { className: "list gv-roles" });
    const sorted = [...roles].sort((a, b) => (a.id === NULL_UUID) - (b.id === NULL_UUID) || (b.id === this.data.profile?.ownerRole) - (a.id === this.data.profile?.ownerRole) || a.name.localeCompare(b.name));
    for (const r of sorted) {
      const li = el("li", { tabIndex: 0, className: `person${this.selectedRole === r.id ? " sel" : ""}` },
        el("span", { className: "name", textContent: r.name || (r.id === NULL_UUID ? "Everyone" : "(no name)") }),
        el("span", { className: "dist", textContent: r.title }),
        el("span", { className: "dist", textContent: `${r.members} member${r.members === 1 ? "" : "s"}` }),
      );
      li.onclick = () => {
        this.selectedRole = this.selectedRole === r.id ? null : r.id;
        this.render();
      };
      ul.append(li);
    }
    const out = [ul];
    if (this.can(GP.ROLE_CREATE)) {
      out.push(el("div", { className: "row actions" }, button("New role…", () => {
        this.selectedRole = "new";
        this.render();
      })));
    }
    if (this.selectedRole) out.push(this.roleDetail(this.selectedRole === "new" ? null : roles.find((r) => r.id === this.selectedRole)));
    return out;
  }

  roleDetail(r) {
    const isNew = !r;
    const everyone = r?.id === NULL_UUID;
    const owners = r && r.id === this.data.profile?.ownerRole;
    const canProps = isNew || this.can(GP.ROLE_PROPERTIES);
    const canActions = (isNew || this.can(GP.ROLE_CHANGE_ACTIONS)) && !owners;
    const name = el("input", { className: "sz-name", value: r?.name || "", maxLength: 20, readOnly: !canProps || everyone, placeholder: "Role name" });
    const title = el("input", { className: "sz-name", value: r?.title || "", maxLength: 20, readOnly: !canProps, placeholder: "Title shown over members' heads" });
    const desc = el("textarea", { rows: 3, value: r?.description || "", readOnly: !canProps, placeholder: "What the role is for" });
    let powers = r?.powers ?? 0n;
    const abilities = el("div", { className: "gv-abilities" });
    for (const [category, list] of ABILITIES) {
      const box = el("div", { className: "gv-cat" }, el("h4", { textContent: category }));
      for (const [bit, label] of list) {
        const c = el("input", { type: "checkbox", checked: (powers & bit) !== 0n, disabled: !canActions });
        c.onchange = () => (powers = c.checked ? powers | bit : powers & ~bit);
        box.append(el("label", { className: "check small" }, c, ` ${label}`));
      }
      abilities.append(box);
    }
    const members = (this.data.roleMembers || []).filter((x) => x.role === r?.id).map((x) => this.agent.nameOf(x.member)).sort();
    const actions = el("div", { className: "row actions wrap" });
    if (canProps || canActions) {
      actions.append(button(isNew ? "Create role" : "Save role", () => {
        if (!name.value.trim() && !everyone) return this.toast("Group", "Give the role a name");
        this.groups.updateRoles(this.id, [{ id: r?.id, name: everyone ? "" : name.value.trim(), title: title.value.trim(), description: desc.value, powers, type: isNew ? ROLE_UPDATE.CREATE : ROLE_UPDATE.ALL }]);
        this.selectedRole = isNew ? null : r.id;
        setTimeout(() => this.load("roles", true), 1200);
      }, { className: "primary" }));
    }
    if (!isNew && !everyone && !owners && this.can(GP.ROLE_DELETE)) {
      actions.append(button("Delete role", async () => {
        if (!(await confirmBox(`Delete the role ${r.name}? Its members keep their other roles.`, { ok: "Delete" }))) return;
        this.groups.updateRoles(this.id, [{ id: r.id, name: r.name, title: r.title, description: r.description, powers: r.powers, type: ROLE_UPDATE.DELETE }]);
        this.selectedRole = null;
        setTimeout(() => this.load("roles", true), 1200);
      }, { className: "danger" }));
    }
    return el("fieldset", { className: "gv-detail" },
      el("legend", { textContent: isNew ? "New role" : r.name || "Everyone" }),
      el("div", { className: "fgrid" }, el("label", {}, "Name", name), el("label", {}, "Title", title), el("label", {}, "Description", desc)),
      !isNew && el("p", { className: "small", textContent: members.length ? `Members: ${members.slice(0, 40).join(", ")}${members.length > 40 ? ` and ${members.length - 40} more` : ""}` : everyone ? "Every member has this role." : "No members." }),
      el("h4", { textContent: owners ? "Abilities (owners can do everything)" : "Abilities" }),
      abilities,
      actions,
    );
  }

  // ---- Notices ---------------------------------------------------------------------------------
  noticesTab() {
    const out = [];
    if (this.can(GP.NOTICES_SEND)) {
      const subject = el("input", { maxLength: 63, placeholder: "Subject" });
      const text = el("textarea", { rows: 4, maxLength: 512, placeholder: "Message" });
      out.push(el("details", { className: "gv-send" },
        el("summary", { textContent: "Send a notice" }),
        el("div", { className: "stack" }, subject, text, el("div", { className: "row actions" }, button("Send notice", () => {
          if (!subject.value.trim()) return this.toast("Group", "Give the notice a subject");
          this.groups.sendNotice(this.id, subject.value.trim(), text.value);
          this.toast("Group", "Notice sent");
          subject.value = text.value = "";
          setTimeout(() => this.load("notices", true), 2000);
        }, { className: "primary" }))),
      ));
    }
    const notices = this.data.notices;
    if (!notices) {
      this.load("notices");
      out.push(el("p", { className: "muted", textContent: this.data.noticesError || "Loading notices…" }));
      return out;
    }
    if (!notices.length) out.push(el("p", { className: "muted", textContent: "No notices in the last 14 days." }));
    const ul = el("ul", { className: "list gv-notices" });
    for (const n of notices) {
      const li = el("li", { tabIndex: 0, className: `person${this.openNotice?.id === n.id ? " sel" : ""}` },
        el("span", { className: "name", textContent: (n.hasAttachment ? "📎 " : "") + (n.subject || "(no subject)") }),
        el("span", { className: "dist", textContent: n.from }),
        el("span", { className: "dist gv-when", textContent: fmtDate(n.time) }),
      );
      li.onclick = () => this.readNotice(n);
      ul.append(li);
    }
    out.push(ul);
    const o = this.openNotice;
    if (o) {
      out.push(el("fieldset", { className: "gv-detail" },
        el("legend", { textContent: o.subject || "(no subject)" }),
        el("p", { className: "small muted", textContent: `From ${o.from} · ${fmtDate(o.time)}` }),
        el("p", { className: "about", textContent: o.message ?? "Loading…" }),
        o.itemName && el("p", { className: "small", textContent: `Attached: ${o.itemName}` }),
      ));
    }
    return out;
  }

  async readNotice(n) {
    if (this.openNotice?.id === n.id) {
      this.openNotice = null;
      return this.render();
    }
    this.openNotice = { ...n, message: null };
    this.render();
    try {
      const full = await this.groups.notice(n.id);
      if (this.openNotice?.id !== n.id) return;
      this.openNotice = { ...n, message: full.message, itemName: full.itemName };
    } catch (e) {
      if (this.openNotice?.id !== n.id) return;
      this.openNotice = { ...n, message: `Could not load the notice: ${e.message}` };
    }
    this.render();
  }

  // ---- membership --------------------------------------------------------------------------------
  async join() {
    const id = this.id;
    const ok = await joinGroup(this.groups, id, this.name, this.toast, this.data.profile);
    if (ok) setTimeout(() => this.id === id && this.render(), 1500);
  }

  async leave() {
    const id = this.id;
    const ok = await leaveGroup(this.groups, id, this.name, this.toast, this.data.profile);
    if (ok && this.id === id) {
      this.tab = "general";
      this.render();
    }
  }

  // ---- a new group ---------------------------------------------------------------------------------
  renderCreate() {
    this.f.el.querySelector(".floater-title h2").textContent = `New group${this.titleSuffix}`;
    const name = el("input", { className: "sz-name", maxLength: 35, required: true, placeholder: "Group name (4–35 characters)" });
    const charter = el("textarea", { rows: 6, placeholder: "What the group is about" });
    const showInList = el("input", { type: "checkbox", checked: true });
    const open = el("input", { type: "checkbox" });
    const fee = el("input", { type: "number", className: "sz-num", min: 0, step: 1, value: 0, disabled: true });
    open.onchange = () => (fee.disabled = !open.checked);
    const mature = el("input", { type: "checkbox" });
    const status = el("p", { className: "status small" });
    const create = button("Create group", async () => {
      const n = name.value.trim();
      if (n.length < 4) return (status.textContent = "The name needs at least 4 characters.");
      create.disabled = true;
      status.textContent = "Creating…";
      try {
        const r = await this.groups.create({ name: n, charter: charter.value, showInList: showInList.checked, open: open.checked, fee: Number(fee.value) || 0, mature: mature.checked });
        if (!r.ok) throw new Error(r.message || "The grid refused to create the group");
        this.toast("Group", r.message || `${n} was created`);
        this.show(r.id, n);
      } catch (e) {
        status.textContent = e.message;
        create.disabled = false;
      }
    }, { className: "primary" });
    this.box.replaceChildren(el("div", { className: "gv-body stack" },
      el("p", { className: "hint", textContent: "Creating a group costs the grid's group fee (L$100 on Second Life), paid from this account. A group needs a second member within 48 hours or it is removed." }),
      el("div", { className: "fgrid" }, el("label", {}, "Name", name), el("label", {}, "Charter", charter)),
      el("fieldset", {},
        el("legend", { textContent: "Options" }),
        el("label", { className: "check" }, showInList, " Show in search"),
        el("label", { className: "check" }, open, " Open enrollment: anyone can join"),
        el("div", { className: "fgrid" }, el("label", {}, "Sign-up fee", el("span", { className: "inline" }, fee, el("span", { className: "hint", textContent: "L$" })))),
        el("label", { className: "check" }, mature, " Moderate content (mature)"),
      ),
      status,
      el("div", { className: "row actions" }, el("span", { className: "grow" }), button("Cancel", () => this.close()), create),
    ));
  }
}
