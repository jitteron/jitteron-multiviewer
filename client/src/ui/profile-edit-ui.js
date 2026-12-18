// My profile: the account's own profile, every part of it editable, shown in
// the side column's Me → Profile tab. Picture, about, web page and search
// listing, first life, interests, display name, picks and classifieds; what
// others see opens in the profile window.
import { Floater, confirmBox } from "./floater.js";
import { textureBox } from "./texture-image.js";
import { NULL_UUID } from "../net/uuid.js";
import { LLSD } from "../net/llsd.js";
import {
  PROFILE_FLAG, WANT_TO, SKILLS, CLASSIFIED_CATEGORIES, MIN_CLASSIFIED_PRICE, ageOf, readClassifiedFlags,
} from "../session/directory.js";
import { ASSET } from "../session/inventory.js";
import { uploadFee, sendWithFee } from "../session/upload-price.js";

/** Second Life's limits; OpenSimulator grids may allow more picks. */
export const MAX_PICKS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXTURE_FOLDERS = [0, 15]; // Textures, Photo album
const PERM = { MOVE: 0x80000, COPY: 0x8000, TRANSFER: 0x2000 };

/** A DOM element: h("p", { className: "x", onclick }, "text", child). */
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k);
  return el;
}
const btn = (label, onclick, props = {}) => h("button", { type: "button", textContent: label, onclick, ...props });
const field = (label, input, hint) => h("label", { className: "pe-field" }, h("span", { textContent: label }), input, hint ? h("span", { className: "hint", textContent: hint }) : null);
const bytesOf = (s) => new TextEncoder().encode(s).length;

/** The form fields that make up the profile (properties and interests), compared to see what changed. */
const EMPTY = {
  image: NULL_UUID, flImage: NULL_UUID, about: "", flAbout: "", url: "", allowPublish: true, maturePublish: false,
  wantTo: [], wantToText: "", skills: [], skillsText: "", languages: "",
};

export class ProfileEditUI {
  /** showProfile(id, name): the profile window, to see the profile as others do. */
  constructor({ agent, world, toast, showProfile }) {
    this.agent = agent;
    this.dir = agent.directory;
    this.world = world;
    this.toast = toast;
    this.showProfile = showProfile;
    this.saved = { ...EMPTY };
    this.form = { ...EMPTY };
    this.data = {};
    this.loaded = false;
    this.f = new Floater("my-profile", "My profile", { width: 440, height: 680 });
    this.f.body.classList.add("pe");
    const show = this.f.show.bind(this.f);
    this.f.show = () => {
      show();
      if (!this.loaded) this.load();
    };
    this.build();
  }

  get assets() {
    return this.world?.assets;
  }

  // ---- layout --------------------------------------------------------------------
  build() {
    const b = this.f.body;
    b.replaceChildren();
    // who: picture, name, born, and a look at the profile as others see it
    this.head = h("div", { className: "pe-head" });
    b.append(this.head);

    // display name (grids with display names)
    this.dnBox = h("details", { className: "pe-sec", hidden: true }, h("summary", { textContent: "Display name" }));
    b.append(this.dnBox);

    // about
    this.picSlot = h("div", { className: "pe-pic-slot" });
    this.about = h("textarea", { rows: 8, className: "pe-text", placeholder: "Tell people about yourself" });
    this.aboutCount = h("span", { className: "hint pe-count" });
    this.url = h("input", { type: "url", className: "sz-url", placeholder: "https://…", maxLength: 254 });
    this.allowPublish = h("input", { type: "checkbox" });
    this.maturePublish = h("input", { type: "checkbox" });
    b.append(h("details", { className: "pe-sec", open: true },
      h("summary", { textContent: "About" }),
      h("div", { className: "pe-picrow" }, this.picSlot, h("div", { className: "pe-picbtns" },
        btn("Choose picture…", () => this.choosePicture("image")),
        btn("Upload picture…", () => this.uploadPicture("image")),
        btn("Remove", () => this.setPicture("image", NULL_UUID), { className: "link" }),
      )),
      field("About me", this.about),
      this.aboutCount,
      field("Web page", this.url),
      h("div", { className: "checks pe-checks" },
        h("label", { className: "check", title: "Others find you in Search → People, and your profile can show on the web" }, this.allowPublish, " Show me in search"),
        h("label", { className: "check", title: "Mark the profile as moderate (mature) content" }, this.maturePublish, " Moderate content"),
      ),
    ));

    // first life
    this.flPicSlot = h("div", { className: "pe-pic-slot" });
    this.flAbout = h("textarea", { rows: 4, className: "pe-text", placeholder: "Something about you outside the world (optional)" });
    this.flCount = h("span", { className: "hint pe-count" });
    b.append(h("details", { className: "pe-sec" },
      h("summary", { textContent: "First life" }),
      h("div", { className: "pe-picrow" }, this.flPicSlot, h("div", { className: "pe-picbtns" },
        btn("Choose picture…", () => this.choosePicture("flImage")),
        btn("Upload picture…", () => this.uploadPicture("flImage")),
        btn("Remove", () => this.setPicture("flImage", NULL_UUID), { className: "link" }),
      )),
      field("About", this.flAbout),
      this.flCount,
    ));

    // interests
    const checks = (names) => names.map((n) => h("label", { className: "check" }, h("input", { type: "checkbox", value: n }), ` ${n}`));
    this.wantBox = h("div", { className: "checks pe-checks" }, checks(WANT_TO));
    this.wantText = h("input", { className: "pe-wide", maxLength: 254, placeholder: "More of what you want to do" });
    this.skillBox = h("div", { className: "checks pe-checks" }, checks(SKILLS));
    this.skillText = h("input", { className: "pe-wide", maxLength: 254, placeholder: "Other skills" });
    this.languages = h("input", { className: "pe-wide", maxLength: 254, placeholder: "English, Norsk, …" });
    b.append(h("details", { className: "pe-sec" },
      h("summary", { textContent: "Interests" }),
      h("h4", { textContent: "I want to" }), this.wantBox, this.wantText,
      h("h4", { textContent: "Skills" }), this.skillBox, this.skillText,
      field("Languages", this.languages),
    ));

    // the save bar for all of the above
    this.status = h("span", { className: "hint grow" });
    this.saveBtn = btn("Save changes", () => this.save(), { className: "primary", disabled: true });
    this.undoBtn = btn("Undo", () => this.fill(this.saved, true), { disabled: true });
    b.append(h("div", { className: "row pe-savebar" }, this.status, this.undoBtn, this.saveBtn));

    // picks and classifieds: each saved on its own
    this.picksBox = h("details", { className: "pe-sec" }, h("summary", { textContent: "Picks" }));
    this.classBox = h("details", { className: "pe-sec" }, h("summary", { textContent: "Classifieds" }));
    b.append(this.picksBox, this.classBox);

    // every change to the form above marks it changed
    b.addEventListener("input", (e) => {
      if (e.target.closest(".pe-sub")) return; // pick and classified forms save themselves
      this.readForm();
    });
    this.fill(EMPTY, true);
  }

  // ---- loading -------------------------------------------------------------------
  /** Gather the profile (again); fields being edited keep what was typed. */
  load() {
    if (!this.agent.region) return;
    this.loaded = true;
    this.cancel?.();
    this.status.textContent = "Loading your profile…";
    this.cancel = this.dir.profile(this.agent.agentId, (data) => this.got(data));
    this.loadDisplayName();
  }

  got(data) {
    this.data = data;
    const p = data.properties, i = data.interests;
    if (p || i) {
      const fresh = { ...this.saved };
      if (p) {
        Object.assign(fresh, {
          image: p.image || NULL_UUID, flImage: p.flImage || NULL_UUID, about: p.about, flAbout: p.flAbout, url: p.url,
          allowPublish: !!(p.flags & PROFILE_FLAG.ALLOW_PUBLISH), maturePublish: !!(p.flags & PROFILE_FLAG.MATURE_PUBLISH),
        });
      }
      if (i) Object.assign(fresh, { wantTo: i.wantTo, wantToText: i.wantToText, skills: i.skills, skillsText: i.skillsText, languages: i.languages });
      const clean = !this.dirty();
      this.saved = fresh;
      if (clean) this.fill(fresh, true);
      else this.readForm();
    }
    this.renderHead();
    this.renderPicks();
    this.renderClassifieds();
    if (data.done) {
      this.status.textContent = p ? "" : "The profile did not load. Close the tab and open it again to retry.";
      this.cancel = null;
    } else if (p) this.status.textContent = "";
  }

  renderHead() {
    const p = this.data.properties;
    const age = p ? ageOf(p.born) : "";
    this.head.replaceChildren(
      h("div", { className: "pe-headtext" },
        h("h3", { textContent: this.agent.fullName || "My profile" }),
        p ? h("div", { className: "hint", textContent: `Born ${p.born}${age ? ` (${age})` : ""}` }) : null,
        p?.partner && p.partner !== NULL_UUID ? h("div", { className: "hint", textContent: `Partner: ${this.agent.nameOf(p.partner)}` }) : null,
      ),
      h("div", { className: "row" },
        btn("See it as others do", () => this.showProfile?.(this.agent.agentId, this.agent.fullName)),
        btn("Reload", () => this.load(), { title: "Load the profile from the grid again" }),
      ),
    );
  }

  // ---- the form ------------------------------------------------------------------
  fill(v, asSaved) {
    if (asSaved) this.saved = { ...this.saved, ...v };
    this.form = { ...v };
    this.about.value = v.about || "";
    this.flAbout.value = v.flAbout || "";
    this.url.value = v.url || "";
    this.allowPublish.checked = !!v.allowPublish;
    this.maturePublish.checked = !!v.maturePublish;
    for (const c of this.wantBox.querySelectorAll("input")) c.checked = (v.wantTo || []).includes(c.value);
    for (const c of this.skillBox.querySelectorAll("input")) c.checked = (v.skills || []).includes(c.value);
    this.wantText.value = v.wantToText || "";
    this.skillText.value = v.skillsText || "";
    this.languages.value = v.languages || "";
    this.showPicture("image");
    this.showPicture("flImage");
    this.readForm();
  }

  readForm() {
    const checked = (box) => [...box.querySelectorAll("input:checked")].map((c) => c.value);
    Object.assign(this.form, {
      about: this.about.value, flAbout: this.flAbout.value, url: this.url.value.trim(),
      allowPublish: this.allowPublish.checked, maturePublish: this.maturePublish.checked,
      wantTo: checked(this.wantBox), wantToText: this.wantText.value, skills: checked(this.skillBox), skillsText: this.skillText.value,
      languages: this.languages.value,
    });
    const flBytes = bytesOf(this.form.flAbout);
    this.aboutCount.textContent = `${this.form.about.length} characters`;
    this.flCount.textContent = `${flBytes} of 254 bytes${flBytes > 254 ? " (the end will be cut off)" : ""}`;
    this.flCount.classList.toggle("warn", flBytes > 254);
    const d = this.dirty();
    this.saveBtn.disabled = !d || !this.data.properties;
    this.undoBtn.disabled = !d;
    if (d) this.status.textContent = "Not saved yet";
    else if (this.status.textContent === "Not saved yet") this.status.textContent = "";
  }

  dirty() {
    return Object.keys(EMPTY).some((k) => JSON.stringify(this.form[k]) !== JSON.stringify(this.saved[k]));
  }

  async save() {
    if (!this.agent.region) return this.toast("Profile", "Log in first.");
    const v = this.form;
    if (v.url && !/^[a-z][a-z0-9+.-]*:/i.test(v.url)) v.url = `https://${v.url}`;
    const props = ["image", "flImage", "about", "flAbout", "url", "allowPublish", "maturePublish"];
    const ints = ["wantTo", "wantToText", "skills", "skillsText", "languages"];
    const changed = (keys) => keys.some((k) => JSON.stringify(v[k]) !== JSON.stringify(this.saved[k]));
    if (changed(props)) this.dir.saveProperties(v);
    if (changed(ints)) this.dir.saveInterests(v);
    this.fill({ ...v }, true);
    this.status.textContent = "Saved";
    this.toast("Profile", "Your profile is saved.");
  }

  // ---- pictures ------------------------------------------------------------------
  showPicture(which) {
    const slot = which === "image" ? this.picSlot : this.flPicSlot;
    slot.replaceChildren(textureBox(this.assets, this.form[which], { className: which === "image" ? "pe-pic" : "pe-pic pe-flpic", empty: "No picture" }));
  }

  setPicture(which, id) {
    this.form[which] = id || NULL_UUID;
    this.showPicture(which);
    this.readForm();
  }

  async choosePicture(which) {
    const id = await chooseTexture(this.agent, this.assets, this.form[which]);
    if (id) this.setPicture(which, id);
  }

  /** A picture from this computer: the grid's free profile-picture upload where it has one, else a texture upload. */
  async uploadPicture(which) {
    const file = await pickFile("image/*");
    if (!file) return;
    try {
      const id = await uploadImage(this.agent, file, which === "image" ? "sl_image_id" : "fl_image_id", (t) => (this.status.textContent = t));
      if (id) {
        this.setPicture(which, id);
        this.status.textContent = "Picture uploaded: save to use it";
      }
    } catch (e) {
      this.status.textContent = "";
      this.toast("Profile", `The picture was not uploaded: ${e.message}`);
    }
  }

  // ---- display name --------------------------------------------------------------
  async loadDisplayName() {
    let dn = null;
    try {
      dn = await this.dir.displayName();
    } catch {}
    const box = this.dnBox;
    box.hidden = !dn || !this.agent.region?.caps?.SetDisplayName;
    if (box.hidden) return;
    const open = box.open;
    box.replaceChildren(h("summary", { textContent: `Display name: ${dn.displayName || dn.username}` }));
    box.open = open;
    const input = h("input", { className: "sz-name", value: dn.displayName, maxLength: 31, placeholder: dn.username });
    const wait = dn.nextUpdate && dn.nextUpdate > new Date();
    const note = wait ? `You can change it again ${dn.nextUpdate.toLocaleString()}.` : "It can be changed about once a week.";
    const set = async (name) => {
      try {
        await this.dir.setDisplayName(dn.displayName, name);
        this.toast("Profile", name ? `Your display name is now "${name}".` : "Your display name is your username again.");
        this.loadDisplayName();
      } catch (e) {
        this.toast("Profile", e.message);
      }
    };
    box.append(
      h("p", { className: "hint", textContent: `Username: ${dn.username}. ${note}` }),
      h("div", { className: "row" },
        input,
        btn("Change", async () => {
          const name = input.value.trim();
          if (!name || name === dn.displayName) return;
          if (await confirmBox(`Change your display name to "${name}"? ${wait ? "" : "You can't change it again for about a week."}`, { ok: "Change", danger: false })) set(name);
        }, { className: "primary", disabled: wait }),
        btn("Use my username", async () => {
          if (await confirmBox("Go back to your username as display name?", { ok: "Reset", danger: false })) set("");
        }, { disabled: wait || dn.isDefault }),
      ),
    );
  }

  // ---- picks ---------------------------------------------------------------------
  renderPicks() {
    const box = this.picksBox;
    if (box.querySelector(".pe-sub")) return; // a pick is being edited
    const picks = this.data.picks || [];
    const open = box.open;
    box.replaceChildren(h("summary", { textContent: `Picks (${picks.length})` }));
    box.open = open;
    const list = h("ul", { className: "list pe-list" });
    for (const p of picks) {
      list.append(h("li", {},
        h("span", { className: "name", textContent: p.name }),
        btn("Edit", () => this.editPick(p)),
        btn("Delete", async () => {
          if (!(await confirmBox(`Delete the pick "${p.name}"?`, { ok: "Delete" }))) return;
          this.dir.deletePick(p.id);
          this.refreshSoon();
        }, { className: "danger" }),
      ));
    }
    if (!picks.length) list.append(h("li", { className: "muted", textContent: this.data.done ? "No picks yet" : "Loading…" }));
    box.append(
      h("p", { className: "hint", textContent: "Favourite places, shown on your profile." }),
      list,
      h("div", { className: "row" }, btn("Add a pick where I am", () => this.editPick(null), { disabled: picks.length >= MAX_PICKS, title: picks.length >= MAX_PICKS ? `At most ${MAX_PICKS} picks` : "" })),
    );
  }

  async editPick(p) {
    let d = { name: this.agent.parcel?.name || this.agent.region?.name || "", desc: "", snapshot: NULL_UUID, global: this.dir.hereGlobal() };
    if (p) {
      try {
        d = await this.dir.pick(this.agent.agentId, p.id);
      } catch (e) {
        return this.toast("Profile", `The pick did not load: ${e.message}`);
      }
    }
    this.subForm(this.picksBox, {
      title: p ? "Change pick" : "New pick",
      d,
      fields: (f) => [
        field("Name", f.input("name", { maxLength: 254 })),
        field("Description", f.textarea("desc", 5, 1022)),
      ],
      save: (v) => {
        this.dir.savePick({ ...v, id: p?.id, parcelId: v.moved ? NULL_UUID : d.parcelId, sortOrder: d.sortOrder });
        this.toast("Profile", p ? "The pick is saved." : "The pick is added.");
      },
      after: () => this.renderPicks(),
    });
  }

  // ---- classifieds ---------------------------------------------------------------
  renderClassifieds() {
    const box = this.classBox;
    if (box.querySelector(".pe-sub")) return;
    const ads = this.data.classifieds || [];
    const open = box.open;
    box.replaceChildren(h("summary", { textContent: `Classifieds (${ads.length})` }));
    box.open = open;
    const list = h("ul", { className: "list pe-list" });
    for (const c of ads) {
      list.append(h("li", {},
        h("span", { className: "name", textContent: c.name }),
        btn("Edit", () => this.editClassified(c)),
        btn("Delete", async () => {
          if (!(await confirmBox(`Delete the classified "${c.name}"? What was paid for it is not refunded.`, { ok: "Delete" }))) return;
          this.dir.deleteClassified(c.id);
          this.refreshSoon();
        }, { className: "danger" }),
      ));
    }
    if (!ads.length) list.append(h("li", { className: "muted", textContent: this.data.done ? "No classifieds" : "Loading…" }));
    box.append(
      h("p", { className: "hint", textContent: `Paid ads in Search → Classifieds; a new one costs at least L$${MIN_CLASSIFIED_PRICE} a week.` }),
      list,
      h("div", { className: "row" }, btn("New classified where I am", () => this.editClassified(null))),
    );
  }

  async editClassified(c) {
    let d = { name: this.agent.parcel?.name || "", desc: "", category: 1, snapshot: NULL_UUID, global: this.dir.hereGlobal(), price: MIN_CLASSIFIED_PRICE, flags: 0 };
    if (c) {
      try {
        d = await this.dir.classified(c.id);
      } catch (e) {
        return this.toast("Profile", `The classified did not load: ${e.message}`);
      }
    }
    const was = readClassifiedFlags(d.flags);
    const paid = c ? d.price : 0;
    this.subForm(this.classBox, {
      title: c ? "Change classified" : "New classified",
      d: { ...d, ...was },
      fields: (f) => {
        const cat = h("select", {}, CLASSIFIED_CATEGORIES.filter(([v]) => v).map(([v, l]) => new Option(l, v)));
        cat.value = String(d.category || 1);
        f.reader("category", () => Number(cat.value));
        const price = h("input", { type: "number", className: "sz-num", min: c ? paid : MIN_CLASSIFIED_PRICE, step: 1, value: d.price || MIN_CLASSIFIED_PRICE });
        f.reader("price", () => Math.max(Number(price.value) || 0, c ? paid : MIN_CLASSIFIED_PRICE));
        return [
          field("Title", f.input("name", { maxLength: 62 })),
          field("Description", f.textarea("desc", 4, 254)),
          field("Category", cat),
          field("Price L$", price, c ? `Paid L$${paid}; it can be raised, not lowered.` : `Charged when it is published (at least L$${MIN_CLASSIFIED_PRICE}).`),
          h("div", { className: "checks pe-checks" },
            h("label", { className: "check" }, f.check("mature"), " Moderate content"),
            h("label", { className: "check", title: "Publish it again each week, paying again" }, f.check("autoRenew"), " Renew every week"),
          ),
        ];
      },
      save: async (v) => {
        const cost = c ? Math.max(0, v.price - paid) : v.price;
        if (cost > 0 && !(await confirmBox(`Publishing ${c ? "the higher price" : "this classified"} costs L$${cost}. Go on?`, { ok: `Pay L$${cost}`, danger: false }))) return false;
        this.dir.saveClassified({ ...v, id: c?.id, parcelId: v.moved ? NULL_UUID : d.parcelId, estate: d.estate || 0 });
        this.toast("Profile", c ? "The classified is saved." : "The classified is published.");
      },
      after: () => this.renderClassifieds(),
    });
  }

  /**
   * The form for one pick or classified, in place of its list: picture,
   * fields, its place (here, or where it was) and Save / Cancel.
   */
  subForm(box, { title, d, fields, save, after }) {
    const v = { name: d.name || "", desc: d.desc || "", snapshot: d.snapshot || NULL_UUID, global: d.global, moved: false, mature: !!d.mature, autoRenew: !!d.autoRenew };
    const readers = [];
    const f = {
      input: (k, props = {}) => {
        const el = h("input", { className: "pe-wide", value: v[k] ?? "", ...props });
        readers.push(() => (v[k] = el.value.trim()));
        return el;
      },
      textarea: (k, rows, max) => {
        const el = h("textarea", { className: "pe-text", rows, value: v[k] ?? "", maxLength: max });
        readers.push(() => (v[k] = el.value));
        return el;
      },
      check: (k) => {
        const el = h("input", { type: "checkbox", checked: !!v[k] });
        readers.push(() => (v[k] = el.checked));
        return el;
      },
      reader: (k, fn) => readers.push(() => (v[k] = fn())),
    };
    const slot = h("div", { className: "pe-pic-slot" });
    const showPic = () => slot.replaceChildren(textureBox(this.assets, v.snapshot, { className: "pe-pic", empty: "No picture" }));
    showPic();
    const where = h("span", { className: "hint" });
    const showWhere = () => {
      const g = v.global;
      where.textContent = g ? `${v.moved ? "Here: " : ""}${d.sim && !v.moved ? `${d.sim} ` : ""}(${Math.round(g[0] % 256)}, ${Math.round(g[1] % 256)}, ${Math.round(g[2])})` : "Where you stand";
    };
    showWhere();
    const close = () => {
      form.remove();
      after();
    };
    const form = h("form", { className: "pe-sub stack" },
      h("h4", { textContent: title }),
      h("div", { className: "pe-picrow" }, slot, h("div", { className: "pe-picbtns" },
        btn("Choose picture…", async () => {
          const id = await chooseTexture(this.agent, this.assets, v.snapshot);
          if (id) (v.snapshot = id), showPic();
        }),
        btn("Upload picture…", async () => {
          const file = await pickFile("image/*");
          if (!file) return;
          try {
            const id = await uploadImage(this.agent, file, null, (t) => (where.textContent = t));
            if (id) (v.snapshot = id), showPic();
          } catch (e) {
            this.toast("Profile", `The picture was not uploaded: ${e.message}`);
          }
          showWhere();
        }),
      )),
      fields(f),
      h("div", { className: "row" }, h("span", { textContent: "Place:" }), where, btn("Use where I am", () => {
        v.global = this.dir.hereGlobal();
        v.moved = true;
        showWhere();
      })),
      h("div", { className: "row" }, h("span", { className: "grow" }), btn("Cancel", close), h("button", { type: "submit", className: "primary", textContent: "Save" })),
    );
    form.onsubmit = async (e) => {
      e.preventDefault();
      readers.forEach((r) => r());
      if (!v.name) return this.toast("Profile", "Give it a name first.");
      if ((await save(v)) === false) return;
      close();
      this.refreshSoon();
    };
    for (const el of box.querySelectorAll(":scope > :not(summary)")) el.remove();
    box.open = true;
    box.append(form);
    form.querySelector("input:not([type=checkbox])")?.focus();
  }

  /** The grid takes a moment to store a change: ask for the lists again shortly. */
  refreshSoon() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.load(), 1500);
  }
}

/** A file chosen on this computer, or null. */
function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h("input", { type: "file", accept });
    input.onchange = () => resolve(input.files?.[0] || null);
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

/**
 * Upload a picture as a texture; resolves to its asset id. `slot` names the
 * profile picture it is for ("sl_image_id", "fl_image_id"): where the grid has
 * a free upload for profile pictures it is used, else a normal (paid) texture
 * upload into the Textures folder.
 */
export async function uploadImage(agent, file, slot, say = () => {}) {
  say("Preparing the picture…");
  const { imageToTexture } = await import("../mcp/j2k.js");
  const tex = await imageToTexture(new Uint8Array(await file.arrayBuffer()), { maxSize: 512 });
  const caps = agent.region?.caps || {};
  if (slot && caps.UploadAgentProfileImage) {
    say("Uploading…");
    const res = await agent.transfers.upload("UploadAgentProfileImage", { "profile-image-asset": slot }, tex.bytes);
    if (!res.new_asset) throw new Error("The grid did not return the picture's id.");
    say("");
    return String(res.new_asset);
  }
  const size = { width: tex.width, height: tex.height };
  const price = (await uploadFee(agent, "texture", size).catch(() => null)) ?? 0;
  if (price > 0 && !(await confirmBox(`Uploading a picture costs L$${price}. Go on?`, { ok: `Pay L$${price}`, danger: false }))) return say(""), null;
  say("Uploading…");
  const inv = agent.inventory;
  const folder = [...(inv?.folders.values() || [])].find((f) => f.type === 0 && !f.library && f.parent === inv.root)?.id || inv?.root;
  const { res } = await sendWithFee(agent, "texture", size, (fee) => agent.transfers.upload("NewFileAgentInventory", {
    folder_id: LLSD.uuid(folder),
    asset_type: "texture",
    inventory_type: "texture",
    name: file.name.replace(/\.[^.]+$/, "") || "Profile picture",
    description: "Profile picture (Jitteron Multiviewer)",
    everyone_mask: LLSD.int(0),
    group_mask: LLSD.int(0),
    next_owner_mask: LLSD.int(PERM.MOVE | PERM.COPY | PERM.TRANSFER),
    expected_upload_cost: LLSD.int(fee),
  }, tex.bytes), { first: price, max: price });
  if (!res.new_asset) throw new Error("The grid did not return the picture's id.");
  agent.requestBalance?.();
  say("");
  return String(res.new_asset);
}

/**
 * Pick a texture from the inventory (or paste a texture key). Textures whose
 * key the grid hides (no full permissions) can't be used and are greyed out.
 * Resolves to the texture's asset id, or null.
 */
export function chooseTexture(agent, assets, current) {
  return new Promise((resolve) => {
    const inv = agent.inventory;
    const d = h("dialog", { className: "tex-chooser" });
    const q = h("input", { type: "search", className: "pe-wide", placeholder: "Search textures and photos" });
    const list = h("ul", { className: "list tc-list" });
    const preview = h("div", { className: "tc-preview" });
    const key = h("input", { className: "mono", placeholder: "or paste a texture key", value: current && current !== NULL_UUID ? current : "" });
    const ok = h("button", { value: "ok", className: "primary", textContent: "Use this picture" });
    let chosen = current && current !== NULL_UUID ? current : null;
    const show = (id) => {
      chosen = id;
      preview.replaceChildren(textureBox(assets, id, { className: "tc-pic", empty: "No picture" }));
      ok.disabled = !id;
    };
    show(chosen);
    key.oninput = () => {
      const v = key.value.trim();
      if (UUID_RE.test(v)) show(v.toLowerCase());
    };
    const textures = () => [...(inv?.items.values() || [])].filter((it) => it.type === ASSET.TEXTURE).sort((a, b) => a.name.localeCompare(b.name));
    const render = () => {
      const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const all = textures().filter((it) => words.every((w) => it.name.toLowerCase().includes(w)));
      list.replaceChildren(...all.slice(0, 300).map((it) => {
        const usable = it.assetId && it.assetId !== NULL_UUID;
        const li = h("li", { textContent: it.name, className: usable ? "person" : "muted", title: usable ? "" : "The grid hides this texture's key (it isn't full permissions)" });
        if (usable) {
          li.onclick = () => {
            for (const x of list.querySelectorAll(".sel")) x.classList.remove("sel");
            li.classList.add("sel");
            key.value = it.assetId;
            show(it.assetId);
          };
          li.ondblclick = () => d.close("ok");
        }
        return li;
      }));
      if (!all.length) list.append(h("li", { className: "muted", textContent: loading ? "Loading your textures…" : "No textures found" }));
      else if (all.length > 300) list.append(h("li", { className: "muted", textContent: `${all.length - 300} more: search to narrow it down` }));
    };
    let loading = true;
    q.oninput = render;
    d.append(h("form", { method: "dialog", className: "stack" },
      h("h3", { textContent: "Choose a picture" }),
      h("div", { className: "tc-cols" }, h("div", { className: "stack tc-left" }, q, list), h("div", { className: "stack" }, preview, key)),
      h("div", { className: "row" }, h("span", { className: "grow" }), h("button", { value: "cancel", textContent: "Cancel" }), ok),
    ));
    d.addEventListener("close", () => {
      d.remove();
      resolve(d.returnValue === "ok" ? chosen : null);
    });
    document.body.append(d);
    d.showModal();
    q.focus();
    render();
    // the Textures and Photo album folders, and whatever else is loaded already
    const roots = [...(inv?.folders.values() || [])].filter((f) => TEXTURE_FOLDERS.includes(f.type) && !f.library).map((f) => f.id);
    Promise.all(roots.map((id) => inv.fetchTree(id, 200).catch(() => {}))).finally(() => {
      loading = false;
      if (d.open) render();
    });
  });
}
