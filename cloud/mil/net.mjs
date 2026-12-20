/**
 * Air-gap host policy. A MIL process may name loopback, private addresses, the
 * enclave's own domain, and explicit single-label names (a compose service).
 * Public SaaS suffixes are refused even if they sit under that domain.
 */

import { SUPABASE_PROJECT } from "../src/limits.mjs";

export const DENIED_SUFFIXES = Object.freeze([
  "cumuluscloud.app",
  "supabase.co",
  "supabase.com",
  "pooler.supabase",
  SUPABASE_PROJECT.ref,
  "googleapis.com",
  "google.com",
  "gstatic.com",
  "cloudflare.com",
  "workers.dev",
  "github.com",
  "githubusercontent.com",
  "npmjs.org",
  "npmjs.com",
  "quay.io",
  "docker.io",
  "amazonaws.com",
  "cloudfront.net",
]);

export function normalizeHost(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

export function isDeniedHost(host) {
  const name = normalizeHost(host);
  if (!name) return true;
  return DENIED_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
}

export function isPrivateIp(host) {
  const name = normalizeHost(host);
  if (name === "::1") return true;
  if (name.includes(":") && /^f[cd][0-9a-f:]+$/i.test(name)) return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  const [a, b] = octets;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isLocalName(host) {
  const name = normalizeHost(host);
  return name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal");
}

/**
 * @param {string} host
 * @param {{ sovereignDomain?: string, extra?: string[] }} [policy]
 */
export function hostAllowed(host, policy = {}) {
  const name = normalizeHost(host);
  if (!name || name === "0.0.0.0" || isDeniedHost(name)) return false;
  if (isLocalName(name) || isPrivateIp(name)) return true;
  const domain = normalizeHost(policy.sovereignDomain);
  if (domain && (name === domain || name.endsWith(`.${domain}`))) return true;
  const extra = policy.extra ?? [];
  return extra.some((item) => normalizeHost(item) === name);
}

/** Single-label compose names only. A dotted name would be a way to sneak in a public host. */
export function parseAllowHosts(value) {
  if (value == null || String(value).trim() === "") return [];
  const hosts = String(value)
    .split(",")
    .map((item) => normalizeHost(item))
    .filter(Boolean);
  for (const host of hosts) {
    if (!/^[a-z0-9-]{1,63}$/.test(host) || host.startsWith("-") || host.endsWith("-")) {
      throw new Error(
        `CUMULUS_MIL_ALLOW_HOSTS entries must be single-label names (refused ${host}). Loopback and the sovereign domain are already allowed.`,
      );
    }
  }
  return hosts;
}

export function installAirgapFetch(allowHosts) {
  const previous = globalThis.fetch;
  const allowed = new Set(allowHosts.map((host) => normalizeHost(host)));
  globalThis.fetch = async function airgapFetch(input, init) {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    let hostname = "";
    try {
      hostname = new URL(raw).hostname;
    } catch {
      throw new Error("air-gap refused an outbound request with no host");
    }
    if (!allowed.has(normalizeHost(hostname))) {
      throw new Error(`air-gap refused outbound ${normalizeHost(hostname)}`);
    }
    return previous(input, init);
  };
  return function restoreAirgapFetch() {
    globalThis.fetch = previous;
  };
}
