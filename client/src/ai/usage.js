// AI usage: what each Grok call used and cost, ported from AIChat (aichat/server/ai/usage.js).
// AIChat keeps a row per call in Postgres; here the rows live in the viewer's own storage
// and the report is worked out in the page.

function int(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function costTicks(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Token counts from an xAI reply, for either API.
 * Chat Completions: usage.prompt_tokens / completion_tokens (+ *_details).
 * Responses: usage.input_tokens / output_tokens (+ *_details).
 * Reasoning tokens are billed as output; they are counted inside `output` and also shown apart.
 */
export function readUsage(data) {
  const u = data?.usage || {};
  const inDetails = u.prompt_tokens_details || u.input_tokens_details || {};
  const outDetails = u.completion_tokens_details || u.output_tokens_details || {};
  const searches = Array.isArray(data?.output) ? data.output.filter((item) => item?.type === "web_search_call").length : 0;
  return {
    input: int(u.prompt_tokens ?? u.input_tokens),
    cached: int(inDetails.cached_tokens ?? u.cached_prompt_text_tokens),
    output: int(u.completion_tokens ?? u.output_tokens),
    reasoning: int(outDetails.reasoning_tokens ?? u.reasoning_tokens),
    searches,
    // xAI bills in "USD ticks" (1 USD = 10^10 ticks) and reports them per call when it can.
    costTicks: costTicks(u.cost_in_usd_ticks),
  };
}

/** Prices as saved in the AI settings: { models: { id: { input, cached, output } }, searchPer1k } (USD). */
export function cleanPrices(body) {
  const price = (value) => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 100000) throw new Error("Prices must be numbers of 0 or more");
    return n;
  };
  const models = {};
  for (const [rawId, row] of Object.entries(body?.models || {})) {
    const id = String(rawId || "").trim().slice(0, 80);
    if (!id || !row || typeof row !== "object") continue;
    const entry = {};
    for (const k of ["input", "cached", "output"]) {
      const v = price(row[k]);
      if (v != null) entry[k] = v;
    }
    if (Object.keys(entry).length) models[id] = entry;
  }
  const out = { models };
  const search = price(body?.searchPer1k);
  if (search != null) out.searchPer1k = search;
  return out;
}

/**
 * One call's cost in USD: what xAI reported, else an estimate from the saved prices
 * (cached input at the cached price, the rest of the input at the input price, output,
 * which includes reasoning, at the output price, plus web searches). null when neither is known.
 */
export function costOf(row, prices = {}) {
  if (row.costTicks != null) return row.costTicks / 1e10;
  const p = prices?.models?.[row.model];
  if (!p) return null;
  const input = Number(p.input ?? 0), cached = Number(p.cached ?? p.input ?? 0), output = Number(p.output ?? 0);
  return (
    (Math.max((row.input || 0) - (row.cached || 0), 0) * input + (row.cached || 0) * cached + (row.output || 0) * output) / 1e6 +
    ((row.searches || 0) * Number(prices.searchPer1k ?? 0)) / 1000
  );
}

/** A usage row as stored. purpose: reply | smart | summary; outcome: spoke | quiet | dropped | saved | error. */
export function usageRow({ chatId, chatName, purpose, outcome, model, effort, own, webSearch, usage, ms, at = Date.now() }) {
  const u = usage || {};
  return {
    at,
    chatId: chatId || "",
    chatName: chatName || "",
    purpose,
    outcome,
    model: String(model || ""),
    effort: String(effort || ""),
    own: Boolean(own),
    webSearch: Boolean(webSearch),
    input: u.input || 0,
    cached: u.cached || 0,
    output: u.output || 0,
    reasoning: u.reasoning || 0,
    searches: u.searches || 0,
    ms: int(ms),
    costTicks: u.costTicks ?? null,
  };
}

function aggregate(rows) {
  const t = { calls: 0, errors: 0, quiet: 0, spoke: 0, dropped: 0, input: 0, cached: 0, output: 0, reasoning: 0, searches: 0, ms: 0, timed: 0, maxMs: 0, cost: null, priced: 0, reported: 0 };
  for (const r of rows) {
    t.calls++;
    if (r.outcome === "error") t.errors++;
    if (r.outcome === "quiet") t.quiet++;
    if (r.outcome === "spoke") t.spoke++;
    if (r.outcome === "dropped") t.dropped++;
    t.input += r.input;
    t.cached += r.cached;
    t.output += r.output;
    t.reasoning += r.reasoning;
    t.searches += r.searches;
    if (r.outcome !== "error") {
      t.ms += r.ms;
      t.timed++;
      if (r.cost != null) t.priced++;
      if (r.costTicks != null) t.reported++;
    }
    t.maxMs = Math.max(t.maxMs, r.ms);
    if (r.cost != null) t.cost = (t.cost || 0) + r.cost;
  }
  t.avgMs = t.timed ? Math.round(t.ms / t.timed) : 0;
  return t;
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map].map(([key, list]) => ({ key, ...aggregate(list) })).sort((a, b) => (b.cost || 0) - (a.cost || 0) || b.input + b.output - (a.input + a.output));
}

/**
 * What the Usage tab shows for the last `hours`: totals, breakdowns by model, call type,
 * key and chat, the newest calls, all-time totals and which models have no price yet.
 * `chatId` narrows it to one account's chat.
 */
export function usageReport(rows, { hours = 24, prices = {}, chatId = "", now = Date.now() } = {}) {
  const mine = (chatId ? rows.filter((r) => r.chatId === chatId) : rows).map((r) => ({ ...r, cost: costOf(r, prices) }));
  const since = now - hours * 3600_000;
  const span = mine.filter((r) => r.at > since);
  const byModel = groupBy(span, (r) => r.model);
  return {
    hours,
    totals: aggregate(span),
    byModel,
    byKind: groupBy(span, (r) => `${r.purpose}/${r.outcome}`),
    byKey: groupBy(span, (r) => (r.own ? "own" : "default")),
    byChat: groupBy(span, (r) => r.chatName || r.chatId),
    recent: span.slice(-50).reverse(),
    allTime: { ...aggregate(mine), firstAt: mine[0]?.at ?? null },
    models: [...new Set(mine.map((r) => r.model).filter(Boolean))].sort(),
    unpriced: byModel.filter((m) => m.key && m.calls - m.errors > m.priced).map((m) => m.key),
  };
}
