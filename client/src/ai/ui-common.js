// Pieces the AI chat window and Settings → AI chat share: a tiny DOM helper,
// number formats, the model and effort pickers.
import { GROK_MODELS, REASONING_EFFORTS, effortsFor } from "./grok.js";

export const PURPOSE = { reply: "Reply (addressed)", smart: "Smart (may stay quiet)", summary: "Memory summary", im: "IM reply", "im-memory": "IM memory (per person)" };
export const OUTCOME = { spoke: "spoke", quiet: "stayed quiet", dropped: "dropped (stop word)", saved: "saved", error: "error" };
export const PERIODS = [
  [24, "24 h"],
  [168, "7 days"],
  [720, "30 days"],
  [8760, "Year"],
];

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false || c === "") continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const fmtInt = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
export function fmtTokens(n) {
  const v = Math.round(Number(n || 0));
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
  return fmtInt(v);
}
export function fmtUsd(n) {
  if (n == null || !Number.isFinite(Number(n))) return "—";
  const v = Number(n);
  if (v === 0) return "$0.00";
  if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}
export const fmtPct = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "—");
export const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
export const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** Text field / select / textarea with a label. */
export function field(label, input, hint) {
  return el("label", {}, label, input, hint ? el("span", { className: "hint" }, hint) : null);
}
export function check(label, input) {
  return el("label", { className: "check" }, input, label);
}

export function flash(node) {
  node.hidden = false;
  clearTimeout(node._t);
  node._t = setTimeout(() => (node.hidden = true), 1500);
}

/**
 * Fill a model <select>: the known Grok models, those the key offers
 * (`live`), and Custom…; returns the custom id to show when `value` is none of them.
 */
export function fillModels(select, value, blank, live = []) {
  select.replaceChildren();
  if (blank) select.append(el("option", { value: "" }, blank));
  const groups = new Map();
  for (const m of GROK_MODELS) {
    if (!groups.has(m.group)) groups.set(m.group, el("optgroup", { label: m.group }));
    groups.get(m.group).append(el("option", { value: m.id }, m.label));
  }
  const known = new Set(GROK_MODELS.map((m) => m.id));
  const extra = live.filter((id) => !known.has(id));
  if (extra.length) groups.set("Offered by your key", el("optgroup", { label: "Offered by your key" }, extra.map((id) => el("option", { value: id }, id))));
  select.append(...groups.values(), el("option", { value: "__custom" }, "Custom…"));
  const ids = new Set([...known, ...extra]);
  select.value = !value ? "" : ids.has(value) ? value : "__custom";
  return value && !ids.has(value) ? value : "";
}

/** Fill a reasoning-effort <select> with what `model` takes (disabled when it takes none). */
export function fillEfforts(select, model, value, blank) {
  const allowed = effortsFor(model);
  select.replaceChildren(el("option", { value: "" }, blank), ...REASONING_EFFORTS.filter((e) => allowed.includes(e.id)).map((e) => el("option", { value: e.id }, e.label)));
  select.value = allowed.includes(value) ? value : "";
  select.disabled = !allowed.length;
}
