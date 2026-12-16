// The AI chat settings every account shares, and the usage report: shown in
// Settings → AI chat (all accounts) and, the usage, in each account's AI chat
// window. Plain DOM, no <form>: Settings is a form dialog itself.
import { confirmBox } from "../ui/floater.js";
import { el, field, flash, fmtInt, fmtTokens, fmtUsd, fmtPct, fmtMs, when, PURPOSE, OUTCOME, PERIODS, fillModels, fillEfforts } from "./ui-common.js";

/** Enter in a text field saves instead of submitting (and closing) a dialog round it. */
function enterSaves(root, save) {
  root.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.tagName === "TEXTAREA" || e.target.tagName === "BUTTON") return;
    e.preventDefault();
    save();
  });
}

/**
 * The shared settings: default xAI key, API address, default and memory
 * models, reasoning effort, global context and prices. Every account's AI
 * chat uses them unless it has its own key or model.
 */
export class SharedSettingsView {
  /**
   * @param service  AiService
   * @param toast    (title, text) => void
   * @param keyFor   () => an account's own key to list models with (else the default key)
   */
  constructor(service, { toast = () => {}, keyFor = () => "" } = {}) {
    this.service = service;
    this.toast = toast;
    this.keyFor = keyFor;
    const i = (this.i = {
      apiKey: el("input", { type: "password", placeholder: "xai-… (leave blank to keep)", autocomplete: "new-password", spellcheck: false }),
      baseUrl: el("input", { type: "text", placeholder: "https://api.x.ai/v1" }),
      model: el("select", {}),
      modelCustom: el("input", { type: "text", maxLength: 80, placeholder: "e.g. grok-4.6" }),
      reasoningEffort: el("select", {}),
      summaryModel: el("select", {}),
      summaryCustom: el("input", { type: "text", maxLength: 80, placeholder: "e.g. grok-4-1-fast-non-reasoning" }),
      globalContext: el("textarea", { rows: 6, placeholder: "Rules for every account's AI: house rules, what to never say, facts about you…" }),
      searchPer1k: el("input", { type: "number", min: 0, step: "any" }),
    });
    this.keyStatus = el("p", { className: "hint" });
    this.customRow = field("Custom default model id", i.modelCustom);
    this.summaryCustomRow = field("Custom memory model id", i.summaryCustom);
    i.model.onchange = () => this.sync();
    i.summaryModel.onchange = () => this.sync();
    this.pricesBody = el("tbody");
    this.el = el(
      "div",
      { className: "ai-form ai-shared" },
      el("p", { className: "hint" }, "Every account's AI chat uses these unless the account has its own key or model (in its AI chat window: AI key, Behaviour)."),
      this.keyStatus,
      field("Default xAI API key", i.apiKey),
      el(
        "div",
        { className: "row actions" },
        el("button", { type: "button", className: "danger", onclick: () => this.service.updateDefaults({ clearApiKey: true }) }, "Remove default key"),
        el("button", { type: "button", onclick: (e) => this.loadModels(e.target) }, "Load models from xAI"),
      ),
      el(
        "details",
        { className: "hint" },
        el("summary", {}, "How to get an xAI API key"),
        el(
          "ol",
          {},
          el("li", {}, "Go to ", el("a", { href: "https://console.x.ai", target: "_blank", rel: "noopener" }, "console.x.ai"), " and sign in (an X account or email works)."),
          el("li", {}, "Add credits or a payment method under Billing, since the API is paid per use."),
          el("li", {}, "Open API Keys, choose Create API key, and copy the key (it starts with xai-)."),
          el("li", {}, "Paste it above and save: every account without a key of its own uses it."),
        ),
      ),
      field("API base URL", i.baseUrl, "xAI's OpenAI-compatible API. In the browser the relay only forwards to the hosts in its AI_PROXY_HOSTS (api.x.ai)."),
      el("div", { className: "row" }, field("Default model", i.model), field("Default reasoning effort", i.reasoningEffort)),
      this.customRow,
      field("Memory model", i.summaryModel, "Writes the memory summaries. Blank follows the default model; a fast, cheap model is enough."),
      this.summaryCustomRow,
      field("Global context", i.globalContext, "Sent with every account's AI after its character and instructions, and overrides them. The memory writer gets it too."),
      el("h3", {}, "Prices (USD per million tokens)"),
      el("p", { className: "hint" }, "Only for calls xAI did not price itself. Blank = unknown."),
      el("div", { className: "ai-scroll" }, el("table", { className: "ai-table" }, el("thead", {}, el("tr", {}, el("th", {}, "Model"), el("th", {}, "Input"), el("th", {}, "Cached"), el("th", {}, "Output"))), this.pricesBody)),
      field("Web search, USD per 1000 searches", i.searchPer1k),
      el(
        "div",
        { className: "row actions" },
        el("button", { type: "button", className: "primary", onclick: () => this.save() }, "Save"),
        el("button", { type: "button", className: "danger", onclick: async () => (await confirmBox("Forget every recorded AI call (usage and cost)?", { ok: "Clear" })) && this.service.clearUsage() }, "Clear usage log"),
        (this.saved = el("span", { className: "hint", hidden: true }, "Saved")),
      ),
    );
    enterSaves(this.el, () => this.save());
  }

  sync() {
    const i = this.i;
    this.customRow.hidden = i.model.value !== "__custom";
    this.summaryCustomRow.hidden = i.summaryModel.value !== "__custom";
    const model = i.model.value === "__custom" ? i.modelCustom.value.trim() : i.model.value;
    fillEfforts(i.reasoningEffort, model, i.reasoningEffort.value || this.service.defaults().reasoningEffort, "None sent");
  }

  save() {
    const i = this.i;
    const prices = { models: {}, searchPer1k: i.searchPer1k.value };
    for (const tr of this.pricesBody.children) {
      const [input, cached, output] = [...tr.querySelectorAll("input")].map((x) => x.value);
      prices.models[tr.dataset.model] = { input, cached, output };
    }
    try {
      this.service.updateDefaults({
        ...(i.apiKey.value.trim() ? { apiKey: i.apiKey.value } : {}),
        baseUrl: i.baseUrl.value,
        model: i.model.value === "__custom" ? i.modelCustom.value : i.model.value,
        reasoningEffort: i.reasoningEffort.value,
        summaryModel: i.summaryModel.value === "__custom" ? i.summaryCustom.value : i.summaryModel.value,
        globalContext: i.globalContext.value,
        prices,
      });
      i.apiKey.value = "";
      flash(this.saved);
    } catch (err) {
      this.toast("AI settings", err.message);
    }
  }

  async loadModels(btn) {
    btn.disabled = true;
    try {
      this.service.liveModels = await this.service.models(this.keyFor());
      this.toast("AI chat", `${this.service.liveModels.length} models offered by the key.`);
      this.service.emit("change", "models");
    } catch (e) {
      this.toast("AI chat", e.message);
    } finally {
      btn.disabled = false;
    }
  }

  render() {
    const d = this.service.publicDefaults(), i = this.i, s = this.service.settings.ai;
    const live = this.service.liveModels || [];
    this.keyStatus.textContent = d.keySet ? `Default key saved (${d.keyHint}).` : "No default key: accounts without their own key stay quiet.";
    i.baseUrl.value = d.baseUrl;
    i.modelCustom.value = fillModels(i.model, s.model || d.model, "", live);
    i.reasoningEffort.value = d.reasoningEffort;
    i.summaryCustom.value = fillModels(i.summaryModel, d.savedSummaryModel, `Same as the default model (${d.model})`, live);
    i.globalContext.value = d.globalContext;
    this.sync();
    fillEfforts(i.reasoningEffort, i.model.value === "__custom" ? i.modelCustom.value : i.model.value, d.reasoningEffort, "None sent");
    const prices = d.prices || { models: {} };
    const models = [...new Set([d.model, d.summaryModel, ...Object.keys(prices.models || {}), ...this.service.report({ hours: 8760 }).models])].filter(Boolean).sort();
    this.pricesBody.replaceChildren(
      ...models.map((m) => {
        const p = prices.models?.[m] || {};
        const num = (v) => el("input", { type: "number", min: 0, step: "any", value: v ?? "" });
        return el("tr", { dataset: { model: m } }, el("td", {}, m), el("td", {}, num(p.input)), el("td", {}, num(p.cached)), el("td", {}, num(p.output)));
      }),
    );
    i.searchPer1k.value = prices.searchPer1k ?? "";
  }
}

/**
 * Usage and cost of the AI calls: tiles, by call, by model, by account and the
 * newest calls, over a period, for all accounts or one.
 */
export class UsageView {
  /**
   * @param service  AiService
   * @param scopes   () => [[value, label]…] for "Calls of"; "" is all accounts
   * @param chatIdOf (scope value) => the chat id to narrow to ("" for all)
   */
  constructor(service, { scopes, chatIdOf = (v) => v, scope = "", hours = 24, pricesWhere = "Settings → AI chat" } = {}) {
    this.service = service;
    this.scopes = scopes;
    this.chatIdOf = chatIdOf;
    this.scope = scope;
    this.hours = hours;
    this.pricesWhere = pricesWhere;
    this.scopeSel = el("select", { onchange: () => ((this.scope = this.scopeSel.value), this.render()) });
    this.periodSel = el("select", { onchange: () => ((this.hours = Number(this.periodSel.value)), this.render()) }, PERIODS.map(([h, l]) => el("option", { value: h }, l)));
    this.body = el("div", { className: "ai-usage-body" });
    this.el = el(
      "div",
      { className: "ai-usage" },
      el("div", { className: "row" }, field("Calls of", this.scopeSel), field("Period", this.periodSel)),
      this.body,
      el("p", { className: "hint" }, `Cost is what xAI reported for a call, else an estimate from the prices in ${pricesWhere}.`),
    );
  }

  render() {
    const opts = this.scopes();
    this.scopeSel.replaceChildren(...opts.map(([v, l]) => el("option", { value: v }, l)));
    if (!opts.some(([v]) => v === this.scope)) this.scope = opts[0]?.[0] ?? "";
    this.scopeSel.value = this.scope;
    this.periodSel.value = String(this.hours);
    const chatId = this.chatIdOf(this.scope);
    const r = this.service.report({ hours: this.hours, chatId });
    const t = r.totals;
    const tile = (label, value, sub = "") => el("div", { className: "ai-tile" }, el("div", { className: "label" }, label), el("div", { className: "value" }, value), sub ? el("div", { className: "sub" }, sub) : null);
    const table = (headers, rows) => el("div", { className: "ai-scroll" }, el("table", { className: "ai-table" }, el("thead", {}, el("tr", {}, headers.map((h) => el("th", {}, h)))), el("tbody", {}, rows)));
    const tokenCells = (x) => [el("td", {}, fmtInt(x.calls)), el("td", {}, fmtTokens(x.input)), el("td", {}, `${fmtTokens(x.cached)} · ${fmtPct(x.cached, x.input)}`), el("td", {}, fmtTokens(x.output)), el("td", {}, fmtTokens(x.reasoning)), el("td", {}, fmtUsd(x.cost))];
    const heads = ["Calls", "Input", "Cached", "Output", "Reasoning", "Cost"];
    const label = (key) => {
      const [p, o] = key.split("/");
      return `${PURPOSE[p] || p} — ${OUTCOME[o] || o}`;
    };
    this.body.replaceChildren(
      el(
        "div",
        { className: "ai-tiles" },
        tile("Cost", fmtUsd(t.cost), t.calls && t.priced < t.calls - t.errors ? `${t.calls - t.errors - t.priced} calls unpriced` : ""),
        tile("Calls", fmtInt(t.calls), `${fmtInt(t.spoke)} spoke · ${fmtInt(t.quiet)} quiet${t.errors ? ` · ${t.errors} errors` : ""}`),
        tile("Input tokens", fmtTokens(t.input), `${fmtPct(t.cached, t.input)} from cache`),
        tile("Output tokens", fmtTokens(t.output), `${fmtTokens(t.reasoning)} reasoning`),
        tile("Avg time", t.avgMs ? fmtMs(t.avgMs) : "—", t.maxMs ? `max ${fmtMs(t.maxMs)}` : ""),
        tile("Web searches", fmtInt(t.searches)),
      ),
      r.unpriced.length ? el("p", { className: "hint" }, `No price for ${r.unpriced.join(", ")}: add one in ${this.pricesWhere}.`) : "",
      t.calls ? el("h3", {}, "By call") : el("p", { className: "hint" }, "No AI calls in this period."),
      t.calls ? table(["Call", ...heads], r.byKind.map((x) => el("tr", {}, el("td", {}, label(x.key)), tokenCells(x)))) : "",
      t.calls ? el("h3", {}, "By model") : "",
      t.calls ? table(["Model", ...heads], r.byModel.map((x) => el("tr", {}, el("td", {}, x.key), tokenCells(x)))) : "",
      t.calls && !chatId ? el("h3", {}, "By account") : "",
      t.calls && !chatId ? table(["Account", ...heads], r.byChat.map((x) => el("tr", {}, el("td", {}, x.key), tokenCells(x)))) : "",
      t.calls ? el("h3", {}, "Newest calls") : "",
      t.calls
        ? table(
            ["When", ...(chatId ? [] : ["Account"]), "Call", "Model", "In", "Cached", "Out", "Time", "Cost"],
            r.recent.map((x) =>
              el(
                "tr",
                { className: x.outcome === "error" ? "error" : "" },
                el("td", {}, when(x.at)),
                chatId ? null : el("td", {}, x.chatName),
                el("td", {}, `${x.purpose}/${OUTCOME[x.outcome] || x.outcome}${x.searches ? ` · web ${x.searches}` : ""}`),
                el("td", {}, `${x.model}${x.effort ? `:${x.effort}` : ""}${x.own ? " · own key" : ""}`),
                el("td", {}, fmtTokens(x.input)),
                el("td", {}, fmtTokens(x.cached)),
                el("td", {}, fmtTokens(x.output)),
                el("td", {}, fmtMs(x.ms)),
                el("td", { title: x.cost == null ? "No price for this model" : x.costTicks != null ? "Reported by xAI" : "Estimated from the saved prices" }, fmtUsd(x.cost)),
              ),
            ),
          )
        : "",
      r.allTime.calls ? el("p", { className: "hint" }, `All time: ${fmtInt(r.allTime.calls)} calls, ${fmtUsd(r.allTime.cost)}${r.allTime.firstAt ? ` since ${when(r.allTime.firstAt)}` : ""}.`) : "",
    );
  }
}

/** The accounts the usage log has calls of, newest name for each: [[chatId, name]…]. */
export function usageAccounts(service) {
  const names = new Map();
  for (const r of service.usage || []) if (r.chatId) names.set(r.chatId, r.chatName || r.chatId);
  for (const [id, c] of service.chats || []) names.set(id, c.session?.label || names.get(id) || id);
  return [...names].sort((a, b) => a[1].localeCompare(b[1]));
}
