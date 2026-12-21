/** Names (lowercased, separators removed) that are always dropped, plus any name containing a fragment below. */
const REDACT_FRAGMENTS = ["authorization", "apikey", "secret", "token", "password", "passwd", "wrappeddek", "wrappedkek", "masterkey", "cookie"];
const RESERVED = new Set(["ts", "level", "msg", "service"]);
const MAX_DEPTH = 4;

function sensitive(key) {
  const norm = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return REDACT_FRAGMENTS.some((fragment) => norm.includes(fragment));
}

function clean(value, depth, seen) {
  if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated]";
  seen.add(value);
  let out;
  if (Array.isArray(value)) out = value.map((item) => clean(item, depth + 1, seen));
  else if (value instanceof Date) out = value;
  else {
    out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (!sensitive(key)) out[key] = clean(inner, depth + 1, seen);
    }
  }
  seen.delete(value);
  return out;
}

/** Fields of one log line with credentials dropped (at any depth), long strings cut, and cycles broken. */
export function safeFields(fields = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (sensitive(key) || RESERVED.has(key)) continue;
    safe[key] = clean(value, 1, new Set());
  }
  return safe;
}

/**
 * One-line JSON log. Sensitive field names (any case, any depth) are dropped so a request log cannot
 * capture credentials or key material.
 * @param {"info" | "warn" | "error"} level
 * @param {string} msg
 * @param {Record<string, unknown>} [fields]
 */
export function log(level, msg, fields = {}) {
  const safe = safeFields(fields);
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    service: "cumulus-cloud",
    ...safe,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}
