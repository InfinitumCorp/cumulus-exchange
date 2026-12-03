// @ts-nocheck: plain-JS runtime module; its public types live in google-ai.d.mts and the tests cover behaviour.
// Parses and validates AI_PROVIDERS_JSON / AI_PROVIDERS_FILE. Pure: no network, never logs a key.
// A bad entry is dropped with one warning; the rest still load.

const KINDS = ["openai", "anthropic", "gemini"];
// Fields that would hold a literal secret. Keys must come from the env var named in apiKeyEnv.
const SECRET_FIELDS = /^(api[-_]?key|key|token|secret|password|authorization|bearer)$/i;
const SECRET_HEADERS = /^(authorization|x-api-key|api-key|x-goog-api-key|proxy-authorization)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function models(v, field) {
  if (v === undefined || v === null || v === "") return [];
  if (v === "auto") return "auto";
  if (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())) return v.map((x) => x.trim());
  throw new Error(`"${field}" must be "auto" or a list of model names`);
}

/** One raw entry -> normalized entry. Throws an Error whose message is safe to show. */
export function validateEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("entry must be an object");
  const name = String(raw.name ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error('"name" must be 1-32 letters, digits, - or _');
  const bad = Object.keys(raw).find((k) => SECRET_FIELDS.test(k));
  if (bad) throw new Error(`"${bad}" would store a secret in the JSON; put the key in an env var and name it in "apiKeyEnv"`);
  const badHeader = Object.keys(raw.headers ?? {}).find((k) => SECRET_HEADERS.test(k));
  if (badHeader) throw new Error(`header "${badHeader}" would store a secret; use "apiKeyEnv" instead`);
  if (raw.apiKeyEnv !== undefined && !ENV_NAME.test(String(raw.apiKeyEnv))) {
    throw new Error('"apiKeyEnv" must be the NAME of an env var, not the key itself');
  }
  if (!KINDS.includes(raw.kind)) throw new Error(`"kind" must be one of ${KINDS.join(", ")}`);
  let baseUrl = raw.baseUrl ? String(raw.baseUrl).replace(/\/+$/, "") : "";
  if (raw.kind === "anthropic" && !baseUrl) baseUrl = "https://api.anthropic.com/v1";
  if (raw.kind === "openai" || raw.kind === "anthropic") {
    let u;
    try { u = new URL(baseUrl); } catch { throw new Error('"baseUrl" must be a URL'); }
    if (u.username || u.password || /[?#]/.test(baseUrl)) throw new Error('"baseUrl" must not contain credentials or a query');
    const local = ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error('"baseUrl" must be https (http only for localhost)');
  }
  const priority = raw.priority === undefined ? 50 : Number(raw.priority);
  if (!Number.isFinite(priority)) throw new Error('"priority" must be a number');
  const smart = models(raw.smart, "smart");
  const fast = models(raw.fast, "fast");
  if (raw.kind !== "gemini" && !smart.length && !fast.length) throw new Error('give "smart" and/or "fast" models, or "auto"');
  return {
    name, kind: raw.kind, baseUrl, apiKeyEnv: raw.apiKeyEnv || "", priority,
    smart: smart.length ? smart : fast, fast: fast.length ? fast : smart,
    headers: Object.fromEntries(Object.entries(raw.headers ?? {}).map(([k, v]) => [k, String(v)])),
    enabled: raw.enabled !== false,
  };
}

/** { entries, warnings } from the env. Never throws. */
export function parseProviders(env = globalThis.process?.env ?? {}) {
  const warnings = [];
  let text = env.AI_PROVIDERS_JSON;
  if (!text && env.AI_PROVIDERS_FILE) {
    try {
      text = globalThis.process?.getBuiltinModule?.("node:fs")?.readFileSync(env.AI_PROVIDERS_FILE, "utf8");
    } catch {
      warnings.push("AI_PROVIDERS_FILE could not be read");
    }
  }
  if (!text || !String(text).trim()) return { entries: [], warnings };
  let arr;
  try { arr = JSON.parse(text); } catch { return { entries: [], warnings: [...warnings, "AI_PROVIDERS_JSON is not valid JSON"] }; }
  if (!Array.isArray(arr)) return { entries: [], warnings: [...warnings, "AI_PROVIDERS_JSON must be a JSON array"] };
  const entries = [];
  arr.forEach((raw, i) => {
    try {
      const e = validateEntry(raw);
      if (entries.some((x) => x.name === e.name)) throw new Error(`duplicate name "${e.name}"`);
      if (e.enabled) entries.push(e);
    } catch (err) {
      warnings.push(`AI provider #${i + 1}${raw?.name ? ` (${String(raw.name).slice(0, 32)})` : ""} skipped: ${err.message}`);
    }
  });
  return { entries, warnings };
}
