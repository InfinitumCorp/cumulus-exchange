const REDACT = new Set([
  "authorization",
  "apikey",
  "secret",
  "secretaccesskey",
  "masterkey",
  "token",
  "password",
  "wrappeddek",
  "wrappedkek",
  "wrappedsecret",
  "bootstraptoken",
  "cookie",
  "setcookie",
  "privatekey",
  "credential",
  "credentials",
  "jwt",
  "sessionid",
  "auth",
  "pwd",
  "pw",
  "bearer",
]);
const REDACT_SUFFIX = ["token", "secret", "password", "passwd", "passphrase", "pw", "pwd", "apikey", "privatekey", "secretkey", "accesskey", "authorization", "cookie", "credential", "credentials", "jwt", "sessionid", "bearer", "signature"];

/** Case- and separator-insensitive: `Authorization`, `access_token` and `clientSecret` are all sensitive. */
function isSensitive(key) {
  const full = key.toLowerCase().replace(/[-_]/g, "");
  // Also test the name without a trailing qualifier/plural: `secrets`, `tokenValue`, `authHeader`, `privateKeyPem`.
  const base = full.replace(/(?:value|header|pem|string|s)$/, "");
  return [full, base].some((name) => REDACT.has(name) || name === "dek" || name === "kek" || REDACT_SUFFIX.some((suffix) => name.endsWith(suffix)));
}

/** Connection strings and URLs may embed a password (`postgres://user:pw@host`); mask it. Also masks
 * `Bearer <token>` and `password=...`-style key/value pairs (query strings, libpq DSNs) in free text. */
function maskUserinfo(text) {
  return maskQuotedSecrets(text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*):(?!\d+(?:\/|$|\s))[^\s]*@/gi, "$1:[redacted]@")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted-private-key]")
    .replace(/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, "[redacted-jwt]")
    .replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/\b((?:proxy-)?authorization\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/\b(x-(?:api-key|auth-token|access-token|amz-security-token)\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/\b((?:bearer|basic)\s+)[\w.~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/\b((?:[\w-]*(?:password|passwd|pwd|pw|passphrase|secret|token|signature|credential|authorization|jwt|session[_-]?id|api[_-]?key|access[_-]?key|secret[_-]?key|cookie|private[_-]?key|bearer|auth))\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"']+)/gi, "$1[redacted]")
    .replace(/\b((?:[\w-]*(?:password|passwd|pwd|pw|passphrase|secret|token|signature|bearer|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|session[_-]?id|jwt|auth|credentials?))\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
  );
}

const QUOTED_SECRET_KEY = /(\\*["'][\w-]*(?:password|passwd|pwd|pw|passphrase|signature|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|bearer|authorization|cookie|private[_-]?key|credentials?|auth|jwt|session[_-]?id)\\*["']\s*:\s*)/gi;
const SCALAR_VALUE = /(?:\\"(?:[^"\\]|\\(?!"))*\\"|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d[\w.+-]*|null|true|false)/y;

/** End index of the balanced `[...]`/`{...}` value starting at `start` (strings respected), or -1. */
function balancedEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
    } else if (ch === "[" || ch === "{") depth++;
    else if ((ch === "]" || ch === "}") && --depth === 0) return i + 1;
  }
  return -1;
}

/** Masks the value (scalar, array or object, however nested) of quoted secret keys in JSON-looking text. */
function maskQuotedSecrets(text) {
  let out = "";
  let last = 0;
  QUOTED_SECRET_KEY.lastIndex = 0;
  for (let m; (m = QUOTED_SECRET_KEY.exec(text)); ) {
    const start = m.index + m[0].length;
    let end = -1;
    if (text[start] === "[" || text[start] === "{") end = balancedEnd(text, start);
    else {
      SCALAR_VALUE.lastIndex = start;
      if (SCALAR_VALUE.test(text)) end = SCALAR_VALUE.lastIndex;
    }
    // Unbalanced/unterminated value (truncated text): fail closed and mask to the end.
    if (end < 0 && /["'[{\\]/.test(text[start] ?? "")) end = text.length;
    if (end < 0) continue;
    out += `${text.slice(last, start)}"[redacted]"`;
    last = end;
    QUOTED_SECRET_KEY.lastIndex = end;
  }
  return out + text.slice(last);
}

const MAX_ITEMS = 100;

/** Drops sensitive keys (also inside nested plain objects/arrays) and truncates long strings. */
function scrub(value, depth = 0) {
  if (typeof value === "string") {
    const masked = maskUserinfo(value);
    return masked.length > 500 ? `${masked.slice(0, 500)}…` : masked;
  }
  // JSON.stringify throws on BigInt, which would drop every field of the line; keep it as a string.
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  // Past the depth cap, drop the subtree: returning it raw would let a nested credential through.
  if (depth >= 4) return "[truncated]";
  // Buffers/typed arrays/ArrayBuffers would expand to one JSON entry per byte (a multi-MB log line);
  // log only their size.
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
  if (Array.isArray(value)) {
    // Cap length so one huge array field cannot produce a multi-MB log line.
    const items = value.slice(0, MAX_ITEMS).map((item) => scrub(item, depth + 1));
    if (value.length > MAX_ITEMS) items.push(`[${value.length - MAX_ITEMS} more items]`);
    return items;
  }
  // Map/Set have no own enumerable keys and would serialise as `{}`; log them as plain data
  // (Map keys go through the same sensitive-name filter as object keys).
  if (value instanceof Set) return scrub([...value], depth);
  if (value instanceof Map) return scrub(Object.fromEntries([...value].map(([k, v]) => [String(k), v])), depth);
  // An Error's name/message/stack are non-enumerable and would serialise as `{}`; keep the
  // diagnostics but not the stack or custom fields (which may carry request data).
  if (value instanceof Error) return { name: value.name, message: scrub(String(value.message), depth + 1) };
  // Class instances that serialise themselves (Date, URL, Buffer) are left to JSON.stringify; any
  // other instance (e.g. a session or client object) has its own fields scrubbed like plain data,
  // as does a null-prototype map (parsed headers/queries).
  // Their toJSON output is scrubbed too, so a custom toJSON cannot hand back a credential.
  if (typeof value.toJSON === "function") return scrub(value.toJSON(), depth + 1);
  const out = {};
  let kept = 0;
  const entries = Object.entries(value);
  for (const [key, inner] of entries) {
    if (isSensitive(key)) continue;
    // Cap key count like array length so one huge map (or Map) cannot produce a multi-MB line.
    if (kept++ >= MAX_ITEMS) {
      out["[truncated]"] = `${entries.length - MAX_ITEMS} more keys (some may be dropped as sensitive)`;
      break;
    }
    out[key] = scrub(inner, depth + 1);
  }
  return out;
}

/**
 * One-line JSON log. Sensitive field names are dropped so a request log cannot
 * capture credentials or key material.
 * @param {"info" | "warn" | "error"} level
 * @param {string} msg
 * @param {Record<string, unknown>} [fields]
 */
export function log(level, msg, fields = {}) {
  // Reserved keys go last so a caller field named `level`, `msg` or `ts` cannot overwrite them.
  let safeMsg;
  try {
    safeMsg = scrub(msg);
  } catch {
    // A non-string msg with a throwing getter/toJSON must not throw out of the logger either.
    safeMsg = "[unloggable msg]";
  }
  const reserved = { ts: new Date().toISOString(), level, msg: safeMsg, service: "cumulus-cloud" };
  let line;
  try {
    line = JSON.stringify({ ...scrub(fields), ...reserved });
  } catch {
    // A circular reference, BigInt or throwing toJSON in a field must not throw out of the logger
    // (it is called from request and shutdown paths); keep the line and flag the dropped fields.
    line = JSON.stringify({ ...reserved, fieldsDropped: true });
  }
  if (level === "error") console.error(line);
  else console.log(line);
}
