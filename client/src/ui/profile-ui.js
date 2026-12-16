// Profile window: a person's full profile on its own, opened from the People
// and Friends lists. It draws the profile with the Search window's code
// (picture, what they wear, groups, interests, picks, classifieds, first life, notes); a group
// link opens in the Search window.
import { Floater } from "./floater.js";
import { SearchUI } from "./search-ui.js";

export class ProfileUI {
  /** openGroup(r): show a group result ({ kind: "group", id, name }) somewhere else. */
  constructor({ agent, world, chat, toast, openGroup }) {
    this.agent = agent;
    this.dir = agent.directory;
    this.world = world;
    this.chat = chat;
    this.toast = toast;
    this.openGroup = openGroup;
    this.history = []; // the profiles this one was reached from (its Back button)
    this.current = null;
    this.f = new Floater("profile", "Profile", { width: 560, height: 600 });
    this.box = Object.assign(document.createElement("div"), { className: "search-detail profile-detail" });
    this.f.body.append(this.box);
    this.f.el.querySelector(".close").onclick = () => this.close();
  }

  /** The X: close the window and stop gathering a profile nobody sees. */
  close() {
    this.f.hide();
    this.cancelProfile?.();
    this.cancelProfile = null;
    this.current = null;
    this.history = [];
  }

  /** Show the profile of the person with this id, starting a fresh Back history. */
  show(id, name) {
    this.history = [];
    this.current = null;
    this.details({ kind: "person", id, name: name || this.agent.nameOf(id) });
    this.f.show();
  }

  /** A link inside the profile: a partner's profile here, a group in the Search window. */
  open(r) {
    if (r.kind !== "person") return this.openGroup?.(r);
    if (this.current) this.history.push(this.current);
    this.details(r);
  }

  back() {
    const prev = this.history.pop();
    if (prev) this.details(prev);
  }

  details(r) {
    this.cancelProfile?.();
    this.cancelProfile = null;
    this.current = r;
    this.profile(r, this.box);
  }
}

// the profile drawing is the Search window's, run against this window's state
for (const k of ["profile", "profileMeta", "profileTab", "profileItem", "backButton", "richText", "slurlLink", "teleportPlace"]) ProfileUI.prototype[k] = SearchUI.prototype[k];
