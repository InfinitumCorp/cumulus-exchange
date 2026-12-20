/**
 * Prometheus text exposition. Names here are the contract for any alert
 * rules. Gauges are filled by the server from the catalog (and, when
 * CUMULUS_BACKUP_DIR is set, the backup manifest). Counters live in process memory and reset on restart.
 */

export const GAUGE_NAMES = [
  "cumulus_up",
  "cumulus_ready",
  "cumulus_tenants",
  "cumulus_buckets",
  "cumulus_objects",
  "cumulus_shares",
  "cumulus_bytes_stored",
  "cumulus_last_backup_timestamp_seconds",
];

export const COUNTER_NAMES = ["cumulus_auth_failures_total", "cumulus_quota_denied_total"];

const HELP = {
  cumulus_up: "1 while the control plane process is serving.",
  cumulus_ready: "1 after the most recent readiness check succeeded.",
  cumulus_tenants: "Tenants persisted in the catalog.",
  cumulus_buckets: "Buckets persisted in the catalog.",
  cumulus_objects: "Objects persisted in the catalog.",
  cumulus_shares: "Share ACL entries persisted in the catalog.",
  cumulus_bytes_stored: "Plaintext bytes charged against tenant quotas.",
  cumulus_last_backup_timestamp_seconds: "Unix time of the last backup stamp, or 0 if none.",
  cumulus_auth_failures_total: "Rejected authentication attempts.",
  cumulus_quota_denied_total: "Uploads rejected because a persisted quota was exceeded.",
  cumulus_http_requests_total: "HTTP requests by plane, method, and status code.",
};

function escapeLabel(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function labelKey(labels) {
  const names = Object.keys(labels).sort();
  return JSON.stringify(names.map((name) => [name, String(labels[name])]));
}

// Label names must match [a-zA-Z_][a-zA-Z0-9_]*; anything else fails the whole scrape.
function safeLabelName(name) {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

// Metric names must match [a-zA-Z_:][a-zA-Z0-9_:]*; an invalid one fails the whole scrape.
function safeMetricName(name) {
  const cleaned = String(name).replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[a-zA-Z_:]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function formatLabels(labels) {
  const names = Object.keys(labels).sort();
  if (names.length === 0) return "";
  // Sanitizing can map two names to one ("a-b" and "a_b"); duplicate label names fail the scrape, so first wins.
  const seen = new Set();
  const parts = [];
  for (const name of names) {
    const safe = safeLabelName(name);
    if (seen.has(safe)) continue;
    seen.add(safe);
    parts.push(`${safe}="${escapeLabel(labels[name])}"`);
  }
  return `{${parts.join(",")}}`;
}

// Prometheus text format spells non-finite samples +Inf, -Inf and NaN; String(Infinity) is
// rejected by the scraper and fails the whole scrape.
// Non-numeric input (undefined, null, junk strings) would print as "undefined" and break the scrape too.
function formatValue(raw) {
  let value = NaN;
  try {
    // Number(Symbol()) and objects with a throwing valueOf would throw and fail the whole scrape.
    if (raw !== null && raw !== undefined && raw !== "") value = Number(raw);
  } catch {
    value = NaN;
  }
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

// req.method is client-controlled; unknown tokens would create an unbounded number of series.
const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

// Anything but a plain object (null, strings, numbers) would be spread into bogus per-character labels.
function normalizeLabels(labels) {
  if (labels === null || typeof labels !== "object" || Array.isArray(labels)) return {};
  // An undefined/null value would print as the literal text "undefined"/"null"; drop it like an absent label.
  // Coerce here so a value whose toString throws (e.g. Object.create(null)) is dropped instead of
  // throwing out of inc()/set() on the request path.
  const out = {};
  for (const [k, v] of Object.entries(labels)) {
    if (v === undefined || v === null) continue;
    try {
      out[k] = String(v);
    } catch {
      // drop the uncoercible label
    }
  }
  return out;
}

export function createMetrics() {
  /** @type {Map<string, { name: string, labels: Record<string, string>, value: number }>} */
  const counters = new Map();
  /** @type {Map<string, { name: string, labels: Record<string, string>, value: number }>} */
  const gauges = new Map();

  // One key per series. The zero-valued defaults must use the same key as inc()/set(), or an
  // update adds a second sample with the same name and labels, and Prometheus rejects the scrape.
  const seriesKey = (name, labels) => `${name}|${labelKey(labels)}`;
  for (const name of GAUGE_NAMES) gauges.set(seriesKey(name, {}), { name, labels: {}, value: 0 });
  for (const name of COUNTER_NAMES) counters.set(seriesKey(name, {}), { name, labels: {}, value: 0 });
  gauges.set(seriesKey("cumulus_up", {}), { name: "cumulus_up", labels: {}, value: 1 });

  return {
    inc(name, labels = {}, by = 1) {
      if (typeof name !== "string" || name === "") return; // would otherwise render as a bogus "undefined" metric
      labels = normalizeLabels(labels); // null would throw in labelKey and take the request path down
      // Counters are monotonic: a NaN or negative increment would poison the series permanently.
      if (typeof by !== "number" || !Number.isFinite(by) || by < 0) return;
      const key = seriesKey(name, labels);
      const current = counters.get(key);
      counters.set(key, { name, labels: { ...labels }, value: (current?.value ?? 0) + by });
    },
    set(name, value, labels = {}) {
      if (typeof name !== "string" || name === "") return;
      labels = normalizeLabels(labels);
      gauges.set(seriesKey(name, labels), { name, labels: { ...labels }, value });
    },
    authFailure() {
      this.inc("cumulus_auth_failures_total");
    },
    quotaDenied() {
      this.inc("cumulus_quota_denied_total");
    },
    request(plane, method, code) {
      // method and code come from the request; one that cannot be stringified must not throw on the request path.
      const text = (v) => {
        try {
          return String(v);
        } catch {
          return undefined;
        }
      };
      const verb = text(method || "GET")?.toUpperCase();
      const status = code === undefined || code === null ? undefined : text(code);
      this.inc("cumulus_http_requests_total", {
        plane: plane ?? "unknown",
        method: KNOWN_METHODS.has(verb) ? verb : "OTHER",
        code: status ?? "unknown",
      });
    },
    render() {
      const lines = [];
      const groups = new Map();
      const push = (sample, kind) => {
        // Group by the sanitized name: two raw names can collapse to one, and a repeated
        // HELP/TYPE block for the same metric fails the scrape.
        const name = safeMetricName(sample.name);
        if (!groups.has(name)) groups.set(name, { rawName: sample.name, kind, samples: [] });
        // One metric name cannot be both gauge and counter; the first kind wins, or the scrape fails.
        if (groups.get(name).kind !== kind) return;
        groups.get(name).samples.push(sample);
      };
      for (const sample of gauges.values()) push(sample, "gauge");
      for (const sample of counters.values()) push(sample, "counter");
      for (const [name, { rawName, kind, samples }] of groups) {
        lines.push(`# HELP ${name} ${(Object.hasOwn(HELP, rawName) ? HELP[rawName] : name)}`);
        lines.push(`# TYPE ${name} ${kind}`);
        const seen = new Set();
        for (const sample of samples) {
          const labels = formatLabels(sample.labels);
          if (seen.has(labels)) continue; // duplicate series after sanitizing; first wins
          seen.add(labels);
          lines.push(`${name}${labels} ${formatValue(sample.value)}`);
        }
      }
      return `${lines.join("\n")}\n`;
    },
  };
}
