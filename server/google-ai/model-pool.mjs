// @ts-nocheck: plain-JS runtime module; its public types live in google-ai.d.mts and the tests cover behaviour.
// Model failover + cool-down shared by every config-defined provider (same rules as the Google router).
// An adapter supplies `call(model, messages, opts) => text` and throws HttpError on a bad status.

export class HttpError extends Error {
  constructor(status, text = "", retryAfter = 0) {
    super(`Provider returned ${status}.`);
    this.name = "HttpError";
    this.status = status;
    this.text = text;
    this.retryAfter = retryAfter;
  }
}

const LIST_TTL = 6 * 3600_000;
const DAY = 86_400_000;
const ZERO_QUOTA = /limit:\s*0(?!\d)|check your plan and billing/i;
// Models a /models list returns that are never chat models.
export const NON_CHAT = /embed|tts|image|imagen|dall-e|whisper|transcri|audio|speech|moderation|rerank|lyria|veo|sora|video|live|robotics|computer-use/i;

/**
 * @param {{ smart: string[]|"auto", fast: string[]|"auto", discover?: () => Promise<string[]>,
 *   call: (model: string, messages: unknown[], opts: object) => Promise<string>, now?: () => number }} cfg
 */
export function createModelPool({ smart, fast, discover, call, now = Date.now }) {
  const cool = new Map();
  let found = null; // { at, ids }
  const cooling = (m) => (cool.get(m) ?? 0) > now();

  async function list(spec) {
    if (Array.isArray(spec)) return spec;
    if (!found || now() - found.at > LIST_TTL) {
      let ids = [];
      try {
        ids = ((await discover?.()) ?? []).filter((id) => !NON_CHAT.test(id));
      } catch { /* none found; retried in a minute */ }
      found = { at: ids.length ? now() : now() - LIST_TTL + 60_000, ids };
    }
    return found.ids;
  }

  /**
   * @param {any[]} messages neutral chat messages
   * @param {{ tier?: string, signal?: AbortSignal, [key: string]: unknown }} [options]
   * @returns {Promise<string>}
   */
  return async function chat(messages, { tier = "smart", signal, ...opts } = {}) {
    let last = null;
    const spec = tier === "fast" && fast?.length ? fast : smart; // an empty fast list uses smart
    for (const model of await list(spec)) {
      if (cooling(model)) continue;
      try {
        const text = await call(model, messages, { ...opts, signal });
        if (String(text).trim()) return text;
        last = new Error("The model sent an empty answer.");
      } catch (err) {
        if (signal?.aborted) throw err;
        last = err;
        const s = err instanceof HttpError ? err.status : 0;
        const wait = err.retryAfter > 0 ? err.retryAfter * 1000 : null;
        if (s === 429) cool.set(model, now() + (ZERO_QUOTA.test(err.text) ? DAY : wait ?? 60_000));
        else if (s === 403 || s === 404) cool.set(model, now() + 600_000);
        else if (s === 0 || s >= 500) cool.set(model, now() + (wait ?? 60_000));
        else throw new Error(`Provider returned ${s}.`); // other 4xx: the request itself is wrong
      }
    }
    throw last ?? new Error("No model is available right now.");
  };
}
