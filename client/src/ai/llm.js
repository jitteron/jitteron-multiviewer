// Grok calls (OpenAI-compatible), ported from AIChat (aichat/server/ai/llm.js).
// `fetch` is supplied by the caller: the desktop app calls xAI directly (native HTTP,
// no CORS); the browser goes through the relay's /api/ai, which only forwards to xAI.
import { effortToSend } from "./grok.js";
import { readUsage } from "./usage.js";

export const AI_TIMEOUT_MS = 60_000;

export function usableKey(key) {
  const text = String(key || "").trim();
  return text && !text.startsWith("xai-your-key") ? text : "";
}

export function maskKey(key) {
  const text = String(key || "");
  if (!text) return "";
  return text.length <= 8 ? "••••" : `${text.slice(0, 4)}••••${text.slice(-4)}`;
}

async function request(path, { method = "GET", body, apiKey, baseUrl, timeoutMs = AI_TIMEOUT_MS, convId = "", fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
        // Same conversation -> same xAI server, where its prompt cache lives.
        ...(convId ? { "x-grok-conv-id": convId } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) throw new Error("AI request timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.error?.message || data?.error || res.statusText;
    throw new Error(`AI request failed (${res.status}): ${detail}`);
  }
  return data;
}

/** The text of a Responses API reply: every output_text part of its message items. */
export function responseText(data) {
  if (typeof data?.output_text === "string") return data.output_text;
  const items = Array.isArray(data?.output) ? data.output : [];
  return items
    .filter((item) => item?.type === "message")
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter((part) => part?.type === "output_text")
    .map((part) => String(part.text || ""))
    .join("");
}

/**
 * One chat completion, returning { text, model, effort, usage, ms }.
 * `ai` is { apiKey, baseUrl, model, reasoningEffort } for this chat; `model` overrides the
 * model (memory summaries). The effort is only sent to models that accept it.
 * `webSearch` uses Grok's server-side Web Search tool, which only exists on the Responses
 * API, so such calls go to /responses. `cacheKey` keeps one chat's calls on the same
 * server so its prompt cache is hit.
 */
export async function completeWithUsage({ messages, ai, model, temperature = 0.8, maxTokens = 400, webSearch = false, cacheKey = "", fetch, timeoutMs = AI_TIMEOUT_MS }) {
  const startedAt = Date.now();
  if (!usableKey(ai?.apiKey)) throw new Error("No AI API key is configured");
  const useModel = String(model || "").trim() || ai.model;
  const effort = effortToSend(useModel, ai.reasoningEffort);
  if (webSearch) {
    const data = await request("/responses", {
      method: "POST",
      apiKey: ai.apiKey,
      baseUrl: ai.baseUrl,
      timeoutMs: Math.max(timeoutMs, 90_000),
      convId: cacheKey,
      fetch,
      body: {
        model: useModel,
        temperature,
        max_output_tokens: Math.max(maxTokens, 2000),
        ...(effort ? { reasoning: { effort } } : {}),
        input: messages,
        tools: [{ type: "web_search" }],
        store: false,
        ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      },
    });
    return { text: responseText(data).trim(), model: useModel, effort, usage: readUsage(data), ms: Date.now() - startedAt };
  }
  const data = await request("/chat/completions", {
    method: "POST",
    apiKey: ai.apiKey,
    baseUrl: ai.baseUrl,
    convId: cacheKey,
    timeoutMs,
    fetch,
    body: {
      model: useModel,
      temperature,
      max_tokens: maxTokens,
      ...(effort ? { reasoning_effort: effort } : {}),
      messages,
    },
  });
  const content = data?.choices?.[0]?.message?.content;
  return { text: String(content || "").trim(), model: useModel, effort, usage: readUsage(data), ms: Date.now() - startedAt };
}

/** Model ids the provider offers for this key (GET /models). */
export async function listModels({ apiKey, baseUrl, fetch }) {
  if (!usableKey(apiKey)) throw new Error("No AI API key is configured");
  const data = await request("/models", { apiKey, baseUrl, timeoutMs: 15_000, fetch });
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return [...new Set(list.map((m) => String(m?.id || "").trim()).filter(Boolean))].sort();
}
