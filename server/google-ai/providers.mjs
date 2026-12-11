// @ts-nocheck: plain-JS runtime module; its public types live in google-ai.d.mts and the tests cover behaviour.
// Pluggable LLM providers from configuration alone (AI_PROVIDERS_JSON / AI_PROVIDERS_FILE).
// Each provider is a chat(messages, { tier, signal }) => text function in the repo's neutral format
// ({role, content} messages in, text out). See server/google-ai/README.md.
import { createGoogleAi } from "./google-ai.mjs";
import { createModelPool, HttpError } from "./model-pool.mjs";
import { parseProviders } from "./provider-config.mjs";

const timeout = (ms, signal) => {
  const t = AbortSignal.timeout(ms);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, t]) : t;
};

async function send(doFetch, url, init, signal, ms = 60_000) {
  let res;
  try {
    res = await doFetch(url, { ...init, signal: timeout(ms, signal) });
  } catch {
    throw new HttpError(0);
  }
  if (!res.ok) throw new HttpError(res.status, await res.text().catch(() => ""), Number(res.headers.get("retry-after")) || 0);
  return res;
}

/** OpenAI-compatible: OpenRouter, Groq, Together, DeepSeek, Mistral, xAI, vLLM, Ollama, LM Studio, OmniRoute... */
function openaiAdapter(e, key, doFetch) {
  const headers = { "content-type": "application/json", ...e.headers, ...(key ? { authorization: `Bearer ${key}` } : {}) };
  return {
    discover: async () => (await (await send(doFetch, `${e.baseUrl}/models`, { headers }, undefined, 15_000)).json()).data?.map((m) => m.id) ?? [],
    call: async (model, messages, { signal, temperature = 0.2, max_tokens = 1200 } = {}) => {
      const res = await send(doFetch, `${e.baseUrl}/chat/completions`, {
        method: "POST", headers, body: JSON.stringify({ model, messages, temperature, max_tokens, stream: false }),
      }, signal);
      const c = (await res.json().catch(() => null))?.choices?.[0]?.message?.content;
      return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
    },
  };
}

/** Anthropic Messages API: system prompt is a field, not a message; key goes in x-api-key. */
function anthropicAdapter(e, key, doFetch) {
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01", ...e.headers, ...(key ? { "x-api-key": key } : {}) };
  return {
    discover: async () => (await (await send(doFetch, `${e.baseUrl}/models?limit=100`, { headers }, undefined, 15_000)).json()).data?.map((m) => m.id) ?? [],
    call: async (model, messages, { signal, temperature = 0.2, max_tokens = 1200 } = {}) => {
      const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const turns = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content) }));
      const res = await send(doFetch, `${e.baseUrl}/messages`, {
        method: "POST", headers, body: JSON.stringify({ model, max_tokens, temperature, ...(system ? { system } : {}), messages: turns }),
      }, signal);
      const c = (await res.json().catch(() => null))?.content;
      return Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("") : "";
    },
  };
}

/** [{ name, priority, chat }] for the configured providers, plus warnings. A bad entry is skipped, not fatal. */
export function providersFromEnv(env = globalThis.process?.env ?? {}, { fetch, now } = {}) {
  const { entries, warnings } = parseProviders(env);
  const doFetch = fetch ?? globalThis.fetch;
  const out = [];
  for (const e of entries) {
    const key = e.apiKeyEnv ? env[e.apiKeyEnv] : "";
    if (e.apiKeyEnv && !key) { warnings.push(`AI provider "${e.name}" skipped: env var ${e.apiKeyEnv} is not set`); continue; }
    if (e.kind === "gemini") {
      try {
        const pin = (l) => (Array.isArray(l) ? l[0] : undefined);
        const g = createGoogleAi({ apiKey: key, fetch, now, smartModel: pin(e.smart), fastModel: pin(e.fast) });
        out.push({ name: e.name, priority: e.priority, chat: (m, o) => g.chat(m, o) });
      } catch {
        warnings.push(`AI provider "${e.name}" skipped: needs "apiKeyEnv"`);
      }
      continue;
    }
    const a = (e.kind === "anthropic" ? anthropicAdapter : openaiAdapter)(e, key, doFetch);
    out.push({ name: e.name, priority: e.priority, chat: createModelPool({ smart: e.smart, fast: e.fast, now, ...a }) });
  }
  return { providers: out, warnings };
}
