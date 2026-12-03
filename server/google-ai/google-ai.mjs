// Google free-tier AI router for Infinitum products. Zero dependencies: Node 18+, Workers, Deno, Bun.
//
// Uses the Gemini API free tier (Google AI Studio key from the theinfinitumcorp@gmail.com
// project; NOT Vertex AI, not paid) through its OpenAI-compatible endpoint. Models are never
// hard-coded: the model list is fetched (cached ~6 h) and ranked into two tiers.
//   smart ("best"): newest Pro, then newest Flash, then largest Gemma.
//   fast  ("auto"): newest Flash-Lite, then newest Flash, then Gemma.
// On 429 / 403 / 404 / 5xx / timeout the model is cooled down and the next ranked model is tried.
// A 400 "User location is not supported" (Russia) cools the whole Google host for 1 hour.
// The key lives on the server only. Do not send end-to-end-encrypted content or keys to it.
// The free tier lets Google use prompts to improve its products.

export const GOOGLE_AI_VERSION = "1.0.0";

const HOST = "https://generativelanguage.googleapis.com/v1beta";
const LIST_TTL = 6 * 3600_000;
const GEO_COOLDOWN = 3600_000;
const STATIC_FALLBACK = ["gemini-flash-latest", "gemini-flash-lite-latest"];
const DROP = /embed|tts|image|imagen|audio|live|robotics|computer-use|aqa|veo|vision|learnlm|transcri/i;

export class GoogleAiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GoogleAiError";
    this.status = status;
  }
}

/** Parses "gemini-2.5-flash-lite-preview-06-17" etc. Null for ids we do not rank. */
export function parseModelId(raw) {
  const id = String(raw).replace(/^models\//, "");
  if (DROP.test(id) || /-latest$/.test(id)) return null;
  const preview = /preview|exp/i.test(id);
  let m = /^gemini-(\d+(?:\.\d+)?)-(pro|flash-lite|flash)(?:-|$)/.exec(id);
  if (m) return { id, family: m[2], version: parseFloat(m[1]), size: 0, preview };
  m = /^gemma-(\d+)[a-z]*-(\d+)b/.exec(id);
  if (m) return { id, family: "gemma", version: Number(m[1]), size: Number(m[2]), preview };
  return null;
}

function rank(models, order) {
  return models
    .filter((m) => order.includes(m.family))
    .sort((a, b) =>
      order.indexOf(a.family) - order.indexOf(b.family) ||
      b.size - a.size || Number(a.preview) - Number(b.preview) || b.version - a.version || a.id.localeCompare(b.id))
    .map((m) => m.id);
}

/** { smart: [ids], fast: [ids] } from the /models response body. */
export function rankModels(body) {
  const ok = (body?.models || [])
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => parseModelId(m.name || m.id || ""))
    .filter(Boolean);
  // Gemma: largest first, then newest. Gemini: newest first. Same comparator handles both.
  return { smart: rank(ok, ["pro", "flash", "gemma"]), fast: rank(ok, ["flash-lite", "flash", "gemma"]) };
}

function splitEnvList(v) {
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
  }
}

/**
 * @param {{ apiKey: string, fetch?: typeof fetch, now?: () => number, timeoutMs?: number,
 *   smartModel?: string, fastModel?: string, fallbackModels?: string[] }} options
 */
export function createGoogleAi({ apiKey, fetch: fetchImpl, now = Date.now, timeoutMs = 30_000, smartModel, fastModel, fallbackModels } = {}) {
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  const doFetch = fetchImpl ?? globalThis.fetch;
  const cool = new Map(); // model id or "*" -> until (ms)
  let cache = null; // { at, ranked }

  const timed = (url, init, signal) => {
    const t = AbortSignal.timeout(timeoutMs);
    return doFetch(url, { ...init, signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, t]) : t });
  };
  const cooling = (k) => (cool.get(k) ?? 0) > now();
  const setCool = (k, ms) => cool.set(k, now() + ms);

  async function ranked() {
    if (cache && now() - cache.at < LIST_TTL) return cache.ranked;
    let r = null;
    try {
      const res = await timed(`${HOST}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey } });
      if (res.ok) r = rankModels(await res.json());
      else if (res.status === 400 && /location is not supported/i.test(await res.text().catch(() => ""))) setCool("*", GEO_COOLDOWN);
    } catch { /* fall back below */ }
    if (!r || (!r.smart.length && !r.fast.length)) {
      const list = fallbackModels?.length ? fallbackModels : STATIC_FALLBACK;
      r = { smart: [...list], fast: [...list].reverse() };
      cache = { at: now() - LIST_TTL + 60_000, ranked: r }; // retry the list in a minute
      return r;
    }
    cache = { at: now(), ranked: r };
    return r;
  }

  async function candidates(tier) {
    const pin = tier === "fast" ? fastModel : smartModel;
    const r = await ranked();
    const list = tier === "fast" ? r.fast : r.smart;
    return pin ? [pin, ...list.filter((m) => m !== pin)] : list;
  }

  const api = {
    candidates,
    /**
     * POSTs an OpenAI-style chat body (tools and stream: true included) to the best available
     * model. Returns the successful Response. Throws GoogleAiError when every model failed.
     */
    async complete(body, { tier = "smart", signal } = {}) {
      if (cooling("*")) throw new GoogleAiError("Google AI is unavailable from here.", 503);
      let last = null;
      for (const model of await candidates(tier)) {
        if (cooling(model)) continue;
        let res;
        try {
          res = await timed(`${HOST}/openai/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ ...body, model }),
          }, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          setCool(model, 30_000);
          last = new GoogleAiError("Couldn't reach Google AI.", 502);
          continue;
        }
        if (res.ok) return res;
        const text = await res.text().catch(() => "");
        if (res.status === 400 && /location is not supported/i.test(text)) {
          setCool("*", GEO_COOLDOWN);
          throw new GoogleAiError("Google AI is not available in this region.", 503);
        }
        const retry = Number(res.headers.get("retry-after"));
        if (res.status === 429 || /RESOURCE_EXHAUSTED/.test(text)) setCool(model, retry > 0 ? retry * 1000 : 60_000);
        else if (res.status === 403 || res.status === 404) setCool(model, 600_000);
        else if (res.status >= 500) setCool(model, retry > 0 ? retry * 1000 : 30_000);
        else throw new GoogleAiError(`Google AI returned ${res.status}.`, 502);
        last = new GoogleAiError(`Google AI returned ${res.status}.`, 502);
      }
      throw last ?? new GoogleAiError("No Google AI model is available right now.", 503);
    },

    /** (messages, { signal, tier }) => text. */
    async chat(messages, { signal, tier = "smart", ...extra } = {}) {
      const res = await api.complete({ messages, temperature: 0.2, max_tokens: 1200, stream: false, ...extra }, { tier, signal });
      const c = (await res.json().catch(() => null))?.choices?.[0]?.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
      if (!text.trim()) throw new GoogleAiError("Google AI sent an empty answer.", 502);
      return text;
    },
  };
  return api;
}

/** GEMINI_API_KEY (or GOOGLE_API_KEY) set → client; otherwise null (provider absent). */
export function googleAiFromEnv(env = globalThis.process?.env ?? {}, { fetch, now } = {}) {
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  return createGoogleAi({
    apiKey, fetch, now,
    smartModel: env.GEMINI_SMART_MODEL || undefined,
    fastModel: env.GEMINI_FAST_MODEL || undefined,
    fallbackModels: env.GEMINI_MODELS_JSON ? splitEnvList(env.GEMINI_MODELS_JSON) : undefined,
  });
}

/**
 * Chains chat callers: tries each in order, falling through on any error.
 * `order` is AI_PROVIDER_ORDER-style ("google,ai,omniroute"); names missing from it are dropped.
 */
export function chainChats(entries, order) {
  const names = order ? String(order).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  const list = entries.filter((e) => e.chat);
  const sorted = names
    ? [...names.map((n) => list.find((e) => e.name === n)).filter(Boolean), ...list.filter((e) => !names.includes(e.name))]
    : list;
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0].chat;
  return async function chain(messages, options) {
    let last;
    for (const e of sorted) {
      try {
        return await e.chat(messages, options);
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        last = err;
      }
    }
    throw last;
  };
}
