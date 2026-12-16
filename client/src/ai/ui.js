// The AI chat window: one account's Grok chat, as AIChat's web app shows it — the live
// transcript with "say" and "AI reply", Behaviour, Memory, the chat's own key and Usage.
// The settings every account falls back on (default key, model, global context, prices)
// are in Settings → AI chat (shared-ui.js). Opened from the session toolbar ("AI chat").
import { Floater, confirmBox } from "../ui/floater.js";
import { effortsFor } from "./grok.js";
import { el, field, check, flash, fmtInt, clock, when, fillModels, fillEfforts } from "./ui-common.js";
import { UsageView } from "./shared-ui.js";
import { compactBatch } from "./engine.js";
import { imBatch } from "./im.js";

export class AiChatWindow {
  /**
   * @param service  AiService
   * @param toast    (title, text) => void
   * @param place    positions a new floater in the centre pane
   */
  constructor(service, { toast, place, openSettings } = {}) {
    this.service = service;
    this.toast = toast || (() => {});
    this.chat = null;
    this.off = [];
    this.tab = "transcript";
    this.f = new Floater("ai-chat", "AI chat", { width: 560, height: 600 });
    place?.(this.f.el);
    this.f.el.classList.add("ai-window");
    this.build();
    this.f.onShow = () => this.render();
    service.on("usage", () => this.f.open && this.tab === "usage" && this.renderUsage());
    this.openSettings = openSettings || (() => {});
    service.on("change", () => this.f.open && this.render());
  }

  get open() {
    return this.f.open;
  }
  show() {
    this.f.show();
  }
  toggle() {
    this.f.toggle();
  }

  /** Show this account's chat (null: no account). */
  setChat(chat) {
    if (chat === this.chat) return;
    for (const off of this.off) off();
    this.off = [];
    this.chat = chat;
    if (chat) {
      this.off.push(chat.on("change", (what) => this.f.open && this.onChange(what)));
      this.off.push(chat.on("lines", (rows) => this.f.open && this.tab === "transcript" && this.appendLines(rows)));
      this.off.push(chat.on("thinking", () => this.f.open && this.renderStatus()));
      chat.ready?.then(() => this.chat === chat && this.f.open && this.render());
    }
    if (this.f.open) this.render();
  }

  onChange(what) {
    if (what === "im") return this.renderStatus(), this.tab === "ims" && this.renderIms(true);
    if (what === "lines") return this.renderStatus(), this.tab === "transcript" && this.renderNote();
    if (what === "status") return this.renderStatus();
    this.render();
  }

  // -------------------------------------------------------------------------
  // Markup
  // -------------------------------------------------------------------------
  build() {
    const b = this.f.body;
    this.enabled = el("input", { type: "checkbox", onchange: () => this.chat?.update({ enabled: this.enabled.checked }) });
    this.statusEl = el("div", { className: "ai-status small" });
    b.append(el("div", { className: "ai-head" }, check("AI chats in nearby chat as this account", this.enabled), this.statusEl));

    const tabs = [
      ["transcript", "Chat"],
      ["behaviour", "Behaviour"],
      ["memory", "Memory"],
      ["ims", "IMs"],
      ["key", "AI key"],
      ["usage", "Usage"],
    ];
    this.tabsEl = el(
      "div",
      { className: "tabs ai-tabs" },
      tabs.map(([id, label]) => el("button", { type: "button", className: "tab", dataset: { tab: id }, onclick: () => this.setTab(id) }, label)),
    );
    b.append(this.tabsEl);
    this.panes = {};
    for (const [id] of tabs) b.append((this.panes[id] = el("div", { className: `ai-pane ai-${id}`, hidden: true })));
    b.append((this.noAccount = el("p", { className: "hint", hidden: true }, "Pick an account in the list first: each account has its own AI chat.")));
    this.buildTranscript();
    this.buildBehaviour();
    this.buildMemory();
    this.buildIms();
    this.buildKey();
    this.buildUsage();
    b.append(
      el(
        "p",
        { className: "hint ai-shared-link" },
        "The default key, models, global context and prices for every account are in ",
        el("a", { href: "#", onclick: (e) => (e.preventDefault(), this.openSettings()) }, "Settings → AI chat"),
        ".",
      ),
    );
  }

  setTab(id) {
    this.tab = id;
    this.render();
  }

  buildTranscript() {
    const p = this.panes.transcript;
    this.note = el("p", { className: "hint ai-note" });
    this.log = el("div", { className: "ai-log", "aria-live": "polite" });
    this.empty = el("p", { className: "hint" }, "Nothing heard yet. With the AI on and the account logged in, everything said in nearby chat shows up here, and the AI joins in when it is called.");
    this.composer = el("textarea", { rows: 2, placeholder: "Say in local chat as this avatar (the AI sees it as its own line)…" });
    this.composer.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.sayTyped();
      }
      e.stopPropagation();
    });
    p.append(
      this.note,
      this.empty,
      this.log,
      el(
        "div",
        { className: "ai-composer" },
        this.composer,
        el(
          "div",
          { className: "row actions" },
          el("button", { type: "button", className: "primary", onclick: () => this.sayTyped() }, "Say"),
          el("button", { type: "button", title: "Ask the AI to answer the conversation right now", onclick: () => this.chat?.replyNow() }, "AI reply"),
        ),
      ),
    );
  }

  sayTyped() {
    const text = this.composer.value.trim();
    if (!text || !this.chat) return;
    const r = this.chat.say(text, "web");
    if (r && !r.delivered) this.toast("AI chat", "Kept in the transcript, but not said: the account is not online.");
    this.composer.value = "";
  }

  buildBehaviour() {
    const f = (this.behaviour = el("form", { className: "ai-form" }));
    const i = (this.bi = {
      botName: el("input", { type: "text", className: "sz-name", maxLength: 40 }),
      persona: el("textarea", { rows: 6, placeholder: "Who the AI is, how it talks, what it knows about this place…" }),
      respondMode: el(
        "select",
        {},
        el("option", { value: "smart" }, "Let the AI decide when to reply"),
        el("option", { value: "mention" }, "Only when its name or a trigger word is said"),
        el("option", { value: "always" }, "Reply to every message"),
      ),
      triggerWords: el("input", { type: "text", placeholder: "comma separated, e.g. bot, jitteron" }),
      stopWords: el("input", { type: "text", placeholder: "comma separated, e.g. bye bot, stop talking" }),
      listenDistance: el("input", { type: "number", className: "sz-num", min: 1, max: 100 }),
      respondTo: el("select", {}, el("option", { value: "everyone" }, "Everyone nearby"), el("option", { value: "owner" }, "Only me: my accounts in this viewer, and the names below")),
      respondNames: el("input", { type: "text", placeholder: "comma separated names, e.g. erlend, jane.doe" }),
      followUpSeconds: el("input", { type: "number", className: "sz-num", min: 0, max: 3600 }),
      cooldownSeconds: el("input", { type: "number", className: "sz-num", min: 0, max: 600 }),
      maxReplyChars: el("input", { type: "number", className: "sz-num", min: 50, max: 1000 }),
      model: el("select", {}),
      modelCustom: el("input", { type: "text", className: "sz-name mono", maxLength: 80, placeholder: "e.g. grok-4.6", autocomplete: "off" }),
      reasoningEffort: el("select", {}),
      webSearch: el("input", { type: "checkbox" }),
      includeObjects: el("input", { type: "checkbox" }),
      objectInclude: el("textarea", { rows: 2, placeholder: "One word per line, e.g. greeter" }),
      objectIgnore: el("textarea", { rows: 2, placeholder: "One word per line, e.g. vendor" }),
    });
    i.model.onchange = () => this.syncModel(i, true);
    this.triggerHint = el("span", { className: "hint" });
    this.customRow = field("Custom model id", i.modelCustom);
    this.effortHint = el("p", { className: "hint" });
    this.namesRow = field("Also these people", i.respondNames, "Matched on the name in chat, ignoring case. A first name matches that person's whole name.");
    i.respondTo.onchange = () => (this.namesRow.hidden = i.respondTo.value !== "owner");
    this.objectRows = el(
      "div",
      { className: "ai-objects" },
      field("Only hear objects whose name contains any of", i.objectInclude, "Empty: every object."),
      field("Ignore objects whose name contains", i.objectIgnore, "Ignore wins when a name matches both lists. Matching ignores case."),
    );
    i.includeObjects.onchange = () => (this.objectRows.hidden = !i.includeObjects.checked);
    f.append(
      field("AI name in chat", i.botName, "Blank: the avatar's first name. The AI speaks as the avatar, so people see the avatar's name either way."),
      field("Character and instructions", i.persona),
      field("When to reply", i.respondMode, "The AI is always active, and always answers when it is named."),
      el("label", {}, "Trigger words", i.triggerWords, this.triggerHint),
      field("Stop words", i.stopWords, "Saying a stop word ends the conversation. The AI then stays quiet, whatever the reply setting, until someone says its name or a trigger word again."),
      field("Listen distance (m)", i.listenDistance, "The AI only hears chat spoken this close to the avatar. Lines from farther away show in grey and are ignored. Normal chat carries 20 m, shouts 100 m."),
      field("Who can trigger it", i.respondTo),
      this.namesRow,
      el("div", { className: "row" }, field("Follow-up window (s)", i.followUpSeconds), field("Cooldown (s)", i.cooldownSeconds)),
      el("p", { className: "hint" }, "After someone talks to the AI, their next lines inside the follow-up window count as talking to it too."),
      field("Max reply length", i.maxReplyChars),
      el("div", { className: "row" }, field("Model", i.model), field("Reasoning effort", i.reasoningEffort)),
      this.customRow,
      this.effortHint,
      check("Let the AI search the web", i.webSearch),
      el("p", { className: "hint" }, "Uses Grok's Web Search tool for news, weather, prices and other current facts. Each search is billed to the xAI key in use, and replies take a few seconds longer."),
      check("Include chat from objects", i.includeObjects),
      this.objectRows,
      el("div", { className: "row actions" }, el("button", { type: "submit", className: "primary" }, "Save"), (this.behaviourSaved = el("span", { className: "hint", hidden: true }, "Saved"))),
    );
    f.onsubmit = (e) => {
      e.preventDefault();
      if (!this.chat) return;
      const model = i.model.value === "__custom" ? i.modelCustom.value.trim() : i.model.value;
      this.chat.update({
        botName: i.botName.value,
        persona: i.persona.value,
        respondMode: i.respondMode.value,
        triggerWords: i.triggerWords.value,
        stopWords: i.stopWords.value,
        listenDistance: i.listenDistance.value,
        respondTo: i.respondTo.value,
        respondNames: i.respondNames.value,
        followUpSeconds: i.followUpSeconds.value,
        cooldownSeconds: i.cooldownSeconds.value,
        maxReplyChars: i.maxReplyChars.value,
        model,
        reasoningEffort: i.reasoningEffort.value,
        webSearch: i.webSearch.checked,
        includeObjects: i.includeObjects.checked,
        objectInclude: i.objectInclude.value,
        objectIgnore: i.objectIgnore.value,
      });
      flash(this.behaviourSaved);
    };
    this.panes.behaviour.append(f);
  }

  /** Fill a model picker: the catalog, models the key offers, and "Custom…". `blank` names the default. */
  fillModels(select, value, blank) {
    return fillModels(select, value, blank, this.service.liveModels || []);
  }

  fillEfforts(select, model, value, blank) {
    fillEfforts(select, model, value, blank);
  }

  syncModel(i, changed) {
    const d = this.service.defaults();
    this.customRow.hidden = i.model.value !== "__custom";
    const model = i.model.value === "__custom" ? i.modelCustom.value.trim() || d.model : i.model.value || d.model;
    this.fillEfforts(i.reasoningEffort, model, changed ? i.reasoningEffort.value : this.chat?.chat.reasoningEffort, `Default (${d.reasoningEffort})`);
    this.effortHint.textContent = effortsFor(model).length ? "" : `${model} picks its own reasoning (or has none), so no effort is sent.`;
  }

  buildMemory() {
    const i = (this.mi = {
      bufferSize: el("input", { type: "number", min: 10, max: 1000 }),
      memoryEnabled: el("input", { type: "checkbox" }),
      memoryMaxLines: el("input", { type: "number", min: 0, max: 5000, step: 1 }),
      memory: el("textarea", { rows: 12, className: "tall", placeholder: "Nothing remembered yet. Lines that leave the buffer are summarized here." }),
    });
    this.memoryMeta = el("p", { className: "hint" });
    const f = el(
      "form",
      { className: "ai-form" },
      field("Buffer size (lines)", i.bufferSize, "The newest lines are kept word for word and given to the AI. Older lines roll out of the buffer in batches."),
      check("Summarize lines that roll out into memory", i.memoryEnabled),
      field("Memory limit (lines)", i.memoryMaxLines, "The longest the memory may grow. When it gets there, the AI merges lines and drops the least important ones. 0 = no limit. Default 200."),
      field("Memory", i.memory),
      this.memoryMeta,
      el(
        "div",
        { className: "row actions" },
        el("button", { type: "submit", className: "primary" }, "Save"),
        el("button", { type: "button", title: "Fold everything in the buffer into memory now", onclick: (e) => this.summarizeNow(e.target) }, "Update memory now"),
        (this.memorySaved = el("span", { className: "hint", hidden: true }, "Saved")),
      ),
      el("hr"),
      el(
        "div",
        { className: "row actions" },
        el("button", { type: "button", className: "danger", onclick: async () => this.chat && (await confirmBox("Clear the buffered lines? The memory stays.", { ok: "Clear" })) && this.chat?.clearBuffer() }, "Clear buffer"),
        el("button", { type: "button", className: "danger", onclick: async () => this.chat && (await confirmBox("Start this account's AI chat over? Settings, buffer and memory are reset, and every IM conversation and what it remembers about each person; the key stays.", { ok: "Start over" })) && this.chat?.reset() }, "Start over"),
      ),
      el("p", { className: "hint" }, "Clearing removes the buffered lines but keeps the memory. Starting over also resets the settings and forgets the memory, including the IM conversations."),
    );
    f.onsubmit = (e) => {
      e.preventDefault();
      this.chat?.update({ bufferSize: i.bufferSize.value, memoryEnabled: i.memoryEnabled.checked, memoryMaxLines: i.memoryMaxLines.value, memory: i.memory.value });
      flash(this.memorySaved);
    };
    this.panes.memory.append(f);
  }

  async summarizeNow(btn) {
    if (!this.chat) return;
    btn.disabled = true;
    try {
      await this.chat.summarizeNow();
      this.toast("AI chat", "Memory updated.");
    } catch (e) {
      this.toast("AI chat", e.message);
    } finally {
      btn.disabled = false;
    }
  }

  buildIms() {
    const i = (this.ii = {
      imEnabled: el("input", { type: "checkbox" }),
      imRespondTo: el("select", {}, el("option", { value: "everyone" }, "Everyone who IMs this account"), el("option", { value: "friends" }, "Only friends"), el("option", { value: "listed" }, "Only the people listed below")),
      imNames: el("input", { type: "text", placeholder: "comma separated names, e.g. jane.doe, bob" }),
      imHandoffMinutes: el("input", { type: "number", min: 0, max: 1440 }),
      imHistory: el("input", { type: "number", min: 10, max: 200 }),
      imMemoryMaxLines: el("input", { type: "number", min: 0, max: 1000 }),
      imMaxPerHour: el("input", { type: "number", min: 1, max: 600 }),
      imTypingWpm: el("input", { type: "number", min: 0, max: 200 }),
    });
    // the main switch takes effect at once, like the per-person ones
    i.imEnabled.onchange = () => this.chat?.update({ imEnabled: i.imEnabled.checked });
    this.imNamesRow = field("Answer these people", i.imNames, "Their whole name, ignoring case (jane.doe or Jane Doe; just jane for Jane Resident).");
    i.imRespondTo.onchange = () => (this.imNamesRow.hidden = i.imRespondTo.value !== "listed");
    const f = el(
      "form",
      { className: "ai-form" },
      check("AI answers IMs as this account", i.imEnabled),
      el("p", { className: "hint" }, "Separate from nearby chat. The AI only answers: when someone IMs, it replies as the avatar, with the character, model and key of this account. It never answers your other accounts in this viewer, offline messages, group chats or objects."),
      field("Who it answers", i.imRespondTo),
      this.imNamesRow,
      field("When you write yourself (minutes)", i.imHandoffMinutes, "When you type in an IM yourself, the AI leaves that conversation to you this long. It sees your lines as its own. 0: it keeps answering."),
      el("div", { className: "row" }, field("History per person (messages)", i.imHistory), field("Memory per person (lines)", i.imMemoryMaxLines)),
      el("p", { className: "hint" }, "The newest messages with each person go to the AI word for word. Older ones are folded into what it remembers about that person, a few at a time. Memory 0 = no limit."),
      field("Typing speed (words per minute)", i.imTypingWpm, "They see \"typing…\" before each line for as long as typing it takes at this speed, so a long answer takes longer. About 40 is an ordinary typist. 0: a few seconds whatever the length."),
      field("Replies per person per hour, at most", i.imMaxPerHour, "A brake, should it end up talking with another bot."),
      el("div", { className: "row actions" }, el("button", { type: "submit", className: "primary" }, "Save"), (this.imSaved = el("span", { className: "hint", hidden: true }, "Saved"))),
    );
    f.onsubmit = (e) => {
      e.preventDefault();
      this.chat?.update({ imEnabled: i.imEnabled.checked, imRespondTo: i.imRespondTo.value, imNames: i.imNames.value, imHandoffMinutes: i.imHandoffMinutes.value, imHistory: i.imHistory.value, imMemoryMaxLines: i.imMemoryMaxLines.value, imMaxPerHour: i.imMaxPerHour.value, imTypingWpm: i.imTypingWpm.value });
      flash(this.imSaved);
    };
    this.imPeople = el("div", { className: "ai-people" });
    this.imPerson = el("div", { className: "ai-person", hidden: true });
    this.imPersonId = "";
    this.panes.ims.append(f, el("h3", {}, "People"), this.imPeople, this.imPerson);
  }

  renderIms(live = false) {
    const c = this.chat, cfg = c.chat, i = this.ii;
    if (!live) {
      i.imEnabled.checked = cfg.imEnabled;
      i.imRespondTo.value = cfg.imRespondTo;
      i.imNames.value = (cfg.imNames || []).join(", ");
      this.imNamesRow.hidden = cfg.imRespondTo !== "listed";
      i.imHandoffMinutes.value = cfg.imHandoffMinutes;
      i.imHistory.value = cfg.imHistory;
      i.imMemoryMaxLines.value = cfg.imMemoryMaxLines;
      i.imMaxPerHour.value = cfg.imMaxPerHour;
      i.imTypingWpm.value = cfg.imTypingWpm ?? 40;
    }
    const people = c.im.list();
    this.imPeople.replaceChildren(
      people.length
        ? el(
            "table",
            { className: "ai-table" },
            el("thead", {}, el("tr", {}, el("th", {}, "AI"), el("th", {}, "Person"), el("th", {}, "Last IM"), el("th", {}, "Messages"), el("th", {}, "Memory"))),
            el(
              "tbody",
              {},
              people.map((p) =>
                el(
                  "tr",
                  { className: `clickable${p.id === this.imPersonId ? " active" : ""}`, title: "Show the conversation and what the AI remembers", onclick: () => this.openPerson(p.id) },
                  el("td", {}, this.personSwitch(p)),
                  el("td", {}, p.name || p.id, p.handedOver ? el("span", { className: "hint" }, " · you are answering") : "", p.unreachable ? el("span", { className: "hint" }, ` · ${p.unreachable}`) : ""),
                  el("td", {}, p.lastAt ? when(p.lastAt) : "—"),
                  el("td", {}, fmtInt(p.count)),
                  el("td", {}, p.memoryLines ? `${p.memoryLines} lines` : "—"),
                ),
              ),
            ),
          )
        : el("p", { className: "hint" }, cfg.imEnabled ? "Nobody has IMed this account since the AI started answering." : "Switch the AI on for IMs above. Each person it talks with gets a line here, with what it remembers about them."),
      people.length ? el("p", { className: "hint" }, "Switch the AI off for one person here, or with the bar on top of their IM. It stays off for them until you switch it on again.") : "",
    );
    if (this.imPersonId && !people.some((p) => p.id === this.imPersonId)) this.imPersonId = "";
    if (this.imPersonId) this.renderPerson(live);
    else this.imPerson.hidden = true;
  }

  /** The AI on/off switch for one person (a row's first cell). */
  personSwitch(p) {
    const c = this.chat;
    const on = !p.off;
    const b = el("button", { type: "button", className: `ai-switch${on ? " on" : ""}`, role: "switch", "aria-checked": String(on), title: on ? `The AI answers ${p.name || "this person"}. Click to stop it for them.` : `The AI is off for ${p.name || "this person"}. Click to let it answer them.` }, on ? "On" : "Off");
    b.onclick = (e) => {
      e.stopPropagation();
      c.im.setOff(p.id, on, p.name);
    };
    return b;
  }

  /** Show one person's conversation and memory (a second click closes it, unless `keep`). */
  openPerson(id, keep = false) {
    this.imPersonId = this.imPersonId === id && !keep ? "" : id;
    this.renderIms(true);
  }

  async renderPerson(live) {
    const c = this.chat, id = this.imPersonId;
    const t = await c.im.thread(id);
    if (this.chat !== c || this.imPersonId !== id) return;
    const box = this.imPerson;
    box.hidden = false;
    const memEl = box.querySelector("textarea");
    // don't throw away an edit in progress
    if (live && memEl && document.activeElement === memEl) return;
    const memory = el("textarea", { rows: 6, className: "tall", placeholder: `Nothing remembered about ${t.name || "them"} yet. Messages that leave the history are summarized here.`, value: t.memory });
    const log = el(
      "div",
      { className: "ai-log" },
      t.rows.slice(-60).map((r) =>
        el(
          "div",
          { className: `ai-line ${r.role === "in" ? "chat" : r.role === "ai" ? "ai" : "web"}` },
          el("span", { className: "time" }, clock(r.at)),
          el("span", { className: "who" }, r.role === "in" ? t.name : r.role === "ai" ? `${c.botName} (AI)` : `${c.botName} (you)`),
          el("span", { className: "text" }, r.text),
        ),
      ),
    );
    const busy = (btn, fn) => async () => {
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        this.toast("AI chat", e.message);
      } finally {
        btn.disabled = false;
      }
    };
    const update = el("button", { type: "button", title: "Fold the whole history with them into the memory now" }, "Update memory now");
    update.onclick = busy(update, () => c.im.summarizeNow(id));
    const saveMem = el("button", { type: "button", className: "primary" }, "Save memory");
    saveMem.onclick = busy(saveMem, async () => {
      await c.im.setMemory(id, memory.value);
      this.toast("AI chat", `Memory about ${t.name || "them"} saved.`);
    });
    const forget = el("button", { type: "button", className: "danger" }, "Forget this person");
    forget.onclick = async () => (await confirmBox(`Forget ${t.name || "this person"}? The AI loses its IM history and memory about them.`, { ok: "Forget" })) && c.im.forget(id);
    box.replaceChildren(
      el("h3", { className: "ai-person-head" }, `${t.name || id}`, this.personSwitch({ id, name: t.name, off: c.im.isOff(id) })),
      el("p", { className: "hint" }, `${t.rows.length} message${t.rows.length === 1 ? "" : "s"} kept word for word (keeps ${c.chat.imHistory}, folds ${imBatch(c.chat)} at a time into memory, ${fmtInt(t.memoryLines)} so far)${t.memoryUpdatedAt ? `; memory updated ${when(t.memoryUpdatedAt)}` : ""}.`),
      log,
      field(`What the AI remembers about ${t.name || "them"}`, memory),
      el("div", { className: "row actions" }, saveMem, update, forget),
    );
    log.scrollTop = log.scrollHeight;
  }

  buildKey() {
    this.keyStatus = el("p", { className: "hint" });
    this.keyInput = el("input", { type: "password", placeholder: "xai-…", autocomplete: "new-password", spellcheck: false });
    this.keyClear = el("button", { type: "button", className: "danger", onclick: () => this.chat?.setKey("") }, "Remove this account's key");
    const f = el(
      "form",
      { className: "ai-form", autocomplete: "off" },
      this.keyStatus,
      field("This account's xAI API key", this.keyInput, "Used only for this account's AI chat. Kept in this viewer's storage on this device, sent only to xAI, and never shown again."),
      el("div", { className: "row actions" }, el("button", { type: "submit", className: "primary" }, "Save key"), this.keyClear, (this.keySaved = el("span", { className: "hint", hidden: true }, "Saved"))),
      el(
        "div",
        { className: "ai-howto" },
        el("h3", {}, "How to get an xAI API key"),
        el(
          "ol",
          {},
          el("li", {}, "Go to ", el("a", { href: "https://console.x.ai", target: "_blank", rel: "noopener" }, "console.x.ai"), " and sign in (an X account or email works)."),
          el("li", {}, "Add credits or a payment method under Billing, since the API is paid per use."),
          el("li", {}, "Open API Keys, choose Create API key, and copy the key (it starts with xai-)."),
          el("li", {}, "Paste it above and save, or save it once as the default key in Settings → AI chat for every account."),
        ),
      ),
    );
    f.onsubmit = (e) => {
      e.preventDefault();
      const k = this.keyInput.value.trim();
      if (!k || !this.chat) return;
      this.chat.setKey(k);
      this.keyInput.value = "";
      flash(this.keySaved);
    };
    this.panes.key.append(f);
  }

  buildUsage() {
    this.usageView = new UsageView(this.service, {
      scopes: () => [["chat", "This account"], ["", "All accounts"]],
      chatIdOf: (v) => (v === "chat" ? this.chat?.id || "-" : ""),
      scope: "chat",
    });
    this.panes.usage.append(this.usageView.el);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  render() {
    const c = this.chat;
    this.f.el.querySelector(".floater-title h2").textContent = c ? `AI chat — ${c.session.label}` : "AI chat";
    for (const b of this.tabsEl.children) b.classList.toggle("active", b.dataset.tab === this.tab);
    const shared = this.tab === "usage";
    for (const [id, p] of Object.entries(this.panes)) p.hidden = id !== this.tab || (!c && !shared);
    this.noAccount.hidden = !!c || shared;
    this.enabled.disabled = !c;
    this.enabled.checked = !!c?.chat.enabled;
    this.renderStatus();
    if (this.tab === "usage") return this.renderUsage();
    if (!c) return;
    if (this.tab === "transcript") this.renderTranscript();
    if (this.tab === "behaviour") this.renderBehaviour();
    if (this.tab === "memory") this.renderMemory();
    if (this.tab === "ims") this.renderIms();
    if (this.tab === "key") this.renderKey();
  }

  renderStatus() {
    const c = this.chat;
    if (!c) return void (this.statusEl.textContent = "No account");
    const s = c.status();
    const parts = [];
    if (!s.enabled) parts.push(s.imEnabled ? "Nearby chat off" : "Off: the AI neither hears nor speaks for this account (IMs: see the IMs tab).");
    else {
      parts.push(s.online ? (s.thinking ? "Thinking…" : s.stopped ? "Stopped by a stop word: waiting to be named" : "Listening") : "Listening once the account is online");
    }
    if (s.imEnabled) parts.push(s.imThinking ? "Writing an IM…" : "Answers IMs");
    if (s.enabled || s.imEnabled) {
      parts.push(s.keySet ? `${s.model}${s.effort && effortsFor(s.model).includes(s.effort) ? ` · ${s.effort}` : ""} · ${s.own ? "own key" : "default key"}` : "No xAI key yet");
    }
    this.statusEl.replaceChildren(parts.join(" · "), s.error ? el("div", { className: "ai-error" }, s.error) : "");
  }

  renderNote() {
    const c = this.chat;
    const n = c.messages.length;
    this.note.textContent = `${n} line${n === 1 ? "" : "s"} in the buffer (keeps ${c.chat.bufferSize}, rolls out ${compactBatch(c.chat)} at a time${c.chat.memoryEnabled ? " into memory" : ""}).`;
    this.empty.hidden = n > 0;
  }

  renderTranscript() {
    this.renderNote();
    this.log.replaceChildren();
    this.appendLines(this.chat.messages, false);
    this.log.scrollTop = this.log.scrollHeight;
  }

  appendLines(rows, scroll = true) {
    const c = this.chat;
    const stick = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 30;
    for (const r of rows) {
      const far = !c.inRange(r);
      this.log.append(
        el(
          "div",
          { className: `ai-line ${r.kind}${far ? " far" : ""}${r.kind === "chat" && !r.isAgent ? " object" : ""}`, title: far ? `Heard ${r.distance} m away: beyond the listen distance, so the AI ignores it` : r.distance != null ? `${r.distance} m away` : "" },
          el("span", { className: "time" }, clock(r.createdAt)),
          el("span", { className: "who" }, r.kind === "ai" ? `${r.speakerName} (AI)` : r.kind === "web" ? `${r.speakerName} (you)` : r.speakerName),
          el("span", { className: "text" }, r.text),
        ),
      );
    }
    if (scroll && stick) this.log.scrollTop = this.log.scrollHeight;
    if (scroll) this.renderNote();
  }

  renderBehaviour() {
    const c = this.chat.chat, i = this.bi;
    i.botName.value = c.botName;
    i.botName.placeholder = this.chat.botName;
    i.persona.value = c.persona;
    i.respondMode.value = c.respondMode;
    i.triggerWords.value = c.triggerWords.join(", ");
    this.triggerHint.textContent = `"${this.chat.botName.split(/\s+/)[0]}" (the first word of the AI name) always counts. Matching ignores case.`;
    i.stopWords.value = c.stopWords.join(", ");
    i.listenDistance.value = c.listenDistance;
    i.respondTo.value = c.respondTo;
    i.respondNames.value = (c.respondNames || []).join(", ");
    this.namesRow.hidden = c.respondTo !== "owner";
    i.followUpSeconds.value = c.followUpSeconds;
    i.cooldownSeconds.value = c.cooldownSeconds;
    i.maxReplyChars.value = c.maxReplyChars;
    i.modelCustom.value = this.fillModels(i.model, c.model, `Default (${this.service.defaults().model})`);
    this.syncModel(i, false);
    i.webSearch.checked = c.webSearch;
    i.includeObjects.checked = c.includeObjects;
    i.objectInclude.value = c.objectInclude.join("\n");
    i.objectIgnore.value = c.objectIgnore.join("\n");
    this.objectRows.hidden = !c.includeObjects;
  }

  renderMemory() {
    const c = this.chat.chat, i = this.mi;
    i.bufferSize.value = c.bufferSize;
    i.memoryEnabled.checked = c.memoryEnabled;
    i.memoryMaxLines.value = c.memoryMaxLines;
    if (document.activeElement !== i.memory) i.memory.value = c.memory;
    const lines = c.memory ? c.memory.split("\n").filter((l) => l.trim()).length : 0;
    this.memoryMeta.textContent = `${lines} line${lines === 1 ? "" : "s"} of memory, from ${fmtInt(c.memoryLines)} chat lines folded in` + (c.memoryUpdatedAt ? `; updated ${when(c.memoryUpdatedAt)}.` : ".");
  }

  renderKey() {
    const k = this.chat.keyInfo();
    const d = this.service.publicDefaults();
    this.keyStatus.textContent = k.own ? `This account uses its own key (${k.hint}).` : d.keySet ? `This account uses the default key (${d.keyHint}) from Settings → AI chat.` : "No key yet: add one here, or a default key in Settings → AI chat.";
    this.keyClear.hidden = !k.own;
  }

  renderUsage() {
    this.usageView.render();
  }
}

