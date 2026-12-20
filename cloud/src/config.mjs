/**
 * Canonical Cumulus domain. cumuluscloud.app is registered at Cloudflare for
 * Cumulus://ID, Cumulus://Cloud, and Cumulus://Mail. This module only names
 * hosts. It does not call Cloudflare or change DNS.
 */

import { isGeoEnabled } from "../../src/lib/geo/hook.mjs";

export const DEFAULT_ROOT_DOMAIN = "cumuluscloud.app";
/** Cumulus://ID client ids (cumulus-id `src/clients.ts`) whose access tokens Drive accepts. */
export const DEFAULT_CID_AUDIENCES = ["cumulus-cloud", "cumulus-exchange", "cumulus-mail"];

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function hostname(value, label) {
  const host = String(value || "").trim().toLowerCase();
  if (!HOST.test(host) || host.includes("*")) {
    throw new Error(`${label} must be an exact hostname`);
  }
  return host;
}

/** Echo a configured URL in an error without leaking credentials embedded in it. */
function redact(value) {
  return String(value).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]*@/i, "$1***@");
}

function httpUrl(value, label, { bare = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is not a URL: ${redact(value)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${label} must be http or https: ${redact(value)}`);
  }
  // The WHATWG parser repairs "https:h", "https:///h" and "https://h\x" into valid URLs, but the raw
  // text is what gets concatenated, so only the canonical "scheme://host" spelling is accepted.
  if (!/^https?:\/\/[^/\\\s]/i.test(String(value)) || String(value).includes("\\")) {
    throw new Error(`${label} must be written as http(s)://host: ${redact(value)}`);
  }
  // Base URLs and issuers are concatenated with paths and compared as strings, so
  // credentials, a query or a fragment would silently corrupt every derived URL.
  // An empty query or fragment ("https://h/?", "https://h/#") parses to "" so check the raw text too.
  // A JWKS URL may carry a query, but never credentials or a fragment (fetch drops the fragment silently).
  if (!bare && (url.username || url.password || url.hash || String(value).includes("#"))) {
    throw new Error(`${label} must not contain credentials or a fragment: ${redact(value)}`);
  }
  if (bare && (url.username || url.password || url.search || url.hash || /[?#]/.test(String(value)))) {
    throw new Error(`${label} must not contain credentials, a query or a fragment: ${redact(value)}`);
  }
}

function exactOrigin(value) {
  const text = String(value || "").trim();
  if (!text || text.includes("*")) {
    throw new Error("CORS origins must be exact origins with no wildcard");
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`CORS origin is not a URL: ${text}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`CORS origin must be http or https: ${text}`);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error(`CORS origin must be scheme and host only: ${text}`);
  }
  return url.origin;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
/** Trimmed env value, or undefined when unset or blank. */
function pick(env, key) {
  const value = env[key]?.trim();
  return value || undefined;
}

export function loadConfig(rawEnv = process.env) {
  const env = {};
  for (const key of ["CUMULUS_ROOT_DOMAIN","CUMULUS_ID_HOST","CUMULUS_CLOUD_HOST","CUMULUS_DRIVE_HOST","CUMULUS_MAIL_HOST","CID_ISSUER","CUMULUS_KEYCLOAK_ISSUER","CUMULUS_KEYCLOAK_AUDIENCE","CUMULUS_KEYCLOAK_JWKS_URL","CUMULUS_PUBLIC_BASE_URL"]) env[key] = pick(rawEnv, key);
  env.CID_AUDIENCES = rawEnv.CID_AUDIENCES;
  env.CUMULUS_CORS_ORIGINS = rawEnv.CUMULUS_CORS_ORIGINS;
  const rootDomain = hostname(env.CUMULUS_ROOT_DOMAIN || DEFAULT_ROOT_DOMAIN, "CUMULUS_ROOT_DOMAIN");
  const idHost = hostname(env.CUMULUS_ID_HOST || `id.${rootDomain}`, "CUMULUS_ID_HOST");
  const cloudHost = hostname(env.CUMULUS_CLOUD_HOST || `cloud.${rootDomain}`, "CUMULUS_CLOUD_HOST");
  const driveHost = hostname(env.CUMULUS_DRIVE_HOST || `drive.${rootDomain}`, "CUMULUS_DRIVE_HOST");
  const mailHost = hostname(env.CUMULUS_MAIL_HOST || `mail.${rootDomain}`, "CUMULUS_MAIL_HOST");
  // Cumulus://ID: people sign in there (OIDC realm issuer). CID_ISSUER points at a mirror.
  const cidIssuer = (env.CID_ISSUER || `https://${idHost}/realms/cumulus`).replace(/\/+$/, "");
  // Client ids whose access tokens (`aud`) Drive accepts: Cloud, the Exchange add-on and Mail.
  const configuredAudiences = (env.CID_AUDIENCES || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  // A blank or comma-only value must not leave Drive with no accepted audiences.
  const cidAudiences = configuredAudiences.length ? [...new Set(configuredAudiences)] : [...DEFAULT_CID_AUDIENCES];
  const issuer = (env.CUMULUS_KEYCLOAK_ISSUER || `https://${idHost}/realms/cumulus`).replace(/\/+$/, "");
  const audience = env.CUMULUS_KEYCLOAK_AUDIENCE || `https://${idHost}`;
  const jwksUrl = env.CUMULUS_KEYCLOAK_JWKS_URL || `${issuer}/protocol/openid-connect/certs`;
  const publicBaseUrl = (env.CUMULUS_PUBLIC_BASE_URL || `https://${driveHost}`).replace(/\/+$/, "");
  httpUrl(publicBaseUrl, "CUMULUS_PUBLIC_BASE_URL", { bare: true });
  httpUrl(issuer, "CUMULUS_KEYCLOAK_ISSUER", { bare: true });
  httpUrl(cidIssuer, "CID_ISSUER", { bare: true });
  httpUrl(jwksUrl, "CUMULUS_KEYCLOAK_JWKS_URL");
  const corsList = env.CUMULUS_CORS_ORIGINS?.split(",").some((item) => item.trim())
    ? env.CUMULUS_CORS_ORIGINS.split(",")
        .filter((item) => item.trim())
        .map((item) => exactOrigin(item))
    : [
        exactOrigin(`https://${idHost}`),
        exactOrigin(`https://${driveHost}`),
        exactOrigin(`https://${cloudHost}`),
        exactOrigin(`https://${mailHost}`),
      ];
  // Repeated entries (including a trailing-slash variant) collapse to one origin.
  const corsOrigins = [...new Set(corsList)];
  return {
    rootDomain,
    idHost,
    cloudHost,
    driveHost,
    mailHost,
    cidIssuer,
    cidAudiences,
    issuer,
    audience,
    jwksUrl,
    publicBaseUrl,
    corsOrigins,
    mailAddressDomain: rootDomain,
    geoEnabled: isGeoEnabled(rawEnv),
  };
}

/** Headers for one request. Unknown origins get no allow-origin header, never `*`. */
export function corsHeaders(requestOrigin, allowlist) {
  if (!requestOrigin || !allowlist.includes(requestOrigin)) return {};
  return {
    "access-control-allow-origin": requestOrigin,
    vary: "Origin",
    "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS",
    // Every request header the API reads, so a cross-origin caller passes the preflight.
    "access-control-allow-headers":
      "authorization, content-type, accept, x-cumulus-purpose, x-cumulus-tenant, x-cumulus-keep-version, x-cumulus-preview-class, x-cumulus-sealed-name, x-share-password",
    "access-control-max-age": "600",
  };
}

/** Validate an http(s) URL from the environment (S3 endpoint, Supabase URL); throws a clear error. */
export function assertHttpUrl(value, label) {
  httpUrl(value, label);
  return value;
}

/**
 * Listen port from CUMULUS_PORT. Unset or blank means `fallback`; anything that is not a whole
 * number in 0-65535 throws a clear error instead of reaching `listen()` as NaN or a float.
 */
export function parsePort(value, fallback = 8092) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return fallback;
  if (!/^\d{1,5}$/.test(text) || Number(text) > 65535) {
    throw new Error(`CUMULUS_PORT must be a whole number from 0 to 65535: ${text}`);
  }
  return Number(text);
}

/**
 * Parse CUMULUS_KEYCLOAK_JWKS_JSON. Returns undefined when unset or blank; anything that is not a
 * JSON object with a `keys` array throws a clear error instead of a bare SyntaxError stack trace.
 */
export function parseJwksJson(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("CUMULUS_KEYCLOAK_JWKS_JSON must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.keys)) {
    throw new Error('CUMULUS_KEYCLOAK_JWKS_JSON must be a JWK set: {"keys": [...]}');
  }
  return parsed;
}
