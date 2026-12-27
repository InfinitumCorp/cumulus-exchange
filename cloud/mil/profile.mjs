/**
 * Boot profile for the MIL edition. Commercial `loadConfig` defaults to
 * cumuluscloud.app; this loader refuses to start unless every host is inside
 * the enclave and every phone-home switch is off. It does not open a socket.
 */

import { loadConfig } from "../src/config.mjs";
import { LIMITS } from "../src/limits.mjs";
import { hostAllowed, isDeniedHost, isPrivateIp, normalizeHost, parseAllowHosts } from "./net.mjs";
import { CLASSIFICATIONS, REGIONS } from "./regions.mjs";

const JWKS_BYTES = 64 * 1024;
const PRIVATE_JWK = ["d", "p", "q", "dp", "dq", "qi", "k"];

export class MilProfileError extends Error {
  /**
   * @param {string[]} reasons
   */
  constructor(reasons) {
    super(reasons.join("\n"));
    this.name = "MilProfileError";
    this.reasons = reasons;
  }
}

function push(reasons, message) {
  reasons.push(message);
}

function parseJwks(raw, reasons) {
  if (Buffer.byteLength(raw) > JWKS_BYTES) {
    push(reasons, "MIL JWKS is larger than 64 KiB");
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    push(reasons, "MIL JWKS is not JSON");
    return null;
  }
  if (!parsed || !Array.isArray(parsed.keys) || parsed.keys.length === 0) {
    push(reasons, "MIL JWKS must be a JWK Set with at least one key");
    return null;
  }
  for (const key of parsed.keys) {
    if (!key || typeof key !== "object") {
      push(reasons, "MIL JWKS contains a key that is not an object");
      continue;
    }
    const leaked = PRIVATE_JWK.find((field) => Object.hasOwn(key, field));
    if (leaked) push(reasons, `MIL JWKS key must be public (refused field ${leaked})`);
    if (key.alg === "none" || key.kty === "oct") push(reasons, "MIL JWKS refuses none and symmetric keys");
  }
  return parsed;
}

function readUrl(value, label, reasons) {
  try {
    return new URL(value);
  } catch {
    push(reasons, `${label} is not a URL`);
    return null;
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {{ jwksText?: string }} [input]
 */
export function loadMilProfile(env, input = {}) {
  const reasons = [];
  if (env.CUMULUS_EDITION !== "mil") {
    push(reasons, 'CUMULUS_EDITION must be "mil". The commercial process is src/main.mjs.');
  }
  if (env.CUMULUS_MIL_AIRGAP !== "1") {
    push(reasons, 'CUMULUS_MIL_AIRGAP must be "1". The MIL edition does not boot on a connected network.');
  }
  if (env.CUMULUS_ALLOW_SUPABASE) push(reasons, "CUMULUS_ALLOW_SUPABASE is refused on the MIL edition");
  if (env.CUMULUS_SUPABASE_URL) push(reasons, "CUMULUS_SUPABASE_URL is refused on the MIL edition");
  if (env.CUMULUS_KEYCLOAK_JWKS_URL) {
    push(reasons, "CUMULUS_KEYCLOAK_JWKS_URL is refused. Mount a public JWKS file instead of fetching keys.");
  }
  if (env.CID_ISSUER) push(reasons, "CID_ISSUER is refused. Set CUMULUS_MIL_ISSUER to the enclave issuer.");
  if (env.INFINITUM_GEO_ENABLED) push(reasons, "INFINITUM_GEO_ENABLED is refused. Geo datasets are not fetched on the MIL edition.");
  const authMode = env.CUMULUS_AUTH_MODE;
  if (authMode && authMode !== "mil") {
    push(reasons, `CUMULUS_AUTH_MODE=${authMode} is refused. The MIL edition verifies a local JWKS and does not call userinfo.`);
  }

  const regionId = env.CUMULUS_MIL_REGION || "";
  const region = Object.hasOwn(REGIONS, regionId) ? REGIONS[regionId] : null;
  if (!region) push(reasons, `CUMULUS_MIL_REGION must be one of ${Object.keys(REGIONS).join(", ")}`);
  const role = env.CUMULUS_MIL_ROLE || "";
  if (role !== "region" && role !== "edge") push(reasons, 'CUMULUS_MIL_ROLE must be "region" or "edge"');
  if (role === "edge" && region && !region.edge) {
    push(reasons, `${regionId} does not host a forward edge. Use gov-east, gov-west, or gov-central.`);
  }
  const site = (env.CUMULUS_MIL_SITE || (role === "region" ? "region" : "")).trim();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(site)) {
    push(reasons, "CUMULUS_MIL_SITE must be a short lowercase name. Edge nodes must set one.");
  }
  const classification = env.CUMULUS_MIL_CLASSIFICATION || "";
  if (!CLASSIFICATIONS.includes(classification)) {
    push(reasons, `CUMULUS_MIL_CLASSIFICATION must be one of ${CLASSIFICATIONS.join(", ")}`);
  }

  const root = normalizeHost(env.CUMULUS_ROOT_DOMAIN);
  if (!root) push(reasons, "CUMULUS_ROOT_DOMAIN is required and must not be the commercial default");
  else if (isDeniedHost(root) || root === "cumuluscloud.app") {
    push(reasons, "CUMULUS_ROOT_DOMAIN is a public SaaS name. Use the enclave domain.");
  }

  let allowHosts = [];
  try {
    allowHosts = parseAllowHosts(env.CUMULUS_MIL_ALLOW_HOSTS);
  } catch (error) {
    push(reasons, error instanceof Error ? error.message : "CUMULUS_MIL_ALLOW_HOSTS was refused");
  }
  const policy = { sovereignDomain: root, extra: allowHosts };

  const issuerUrl = readUrl(env.CUMULUS_MIL_ISSUER || "", "CUMULUS_MIL_ISSUER", reasons);
  if (issuerUrl) {
    const privateIssuer = isPrivateIp(issuerUrl.hostname) || normalizeHost(issuerUrl.hostname) === "localhost";
    if (issuerUrl.protocol !== "https:" && !(issuerUrl.protocol === "http:" && privateIssuer)) {
      push(reasons, "CUMULUS_MIL_ISSUER must be https, or http on loopback or a private address");
    }
    if (!hostAllowed(issuerUrl.hostname, policy)) push(reasons, "CUMULUS_MIL_ISSUER host is outside the enclave");
  }
  const audience = String(env.CUMULUS_MIL_AUDIENCE || "");
  if (!audience || audience.length > 200 || audience.includes("*") || isDeniedHost(audience)) {
    push(reasons, "CUMULUS_MIL_AUDIENCE must be an exact enclave audience with no wildcard");
  } else {
    try {
      const asUrl = new URL(audience);
      if (!hostAllowed(asUrl.hostname, policy)) push(reasons, "CUMULUS_MIL_AUDIENCE host is outside the enclave");
    } catch {
      /* a bare audience token is allowed */
    }
  }

  const jwksText = input.jwksText ?? env.CUMULUS_MIL_JWKS_JSON ?? "";
  const jwks = jwksText ? parseJwks(jwksText, reasons) : null;
  if (!jwks) {
    push(
      reasons,
      "A local public JWKS is required. Pass CUMULUS_MIL_JWKS_JSON, or read CUMULUS_MIL_JWKS_FILE and pass its text. Remote JWKS URLs are refused.",
    );
  }

  for (const name of ["CUMULUS_BOOTSTRAP_TOKEN", "CUMULUS_SHARE_SECRET"]) {
    if (!env[name] || env[name].length < 16) push(reasons, `${name} is required (at least 16 characters)`);
  }
  if (!env.CUMULUS_MIL_TRANSFER_KEY || env.CUMULUS_MIL_TRANSFER_KEY.length < 32) {
    push(reasons, "CUMULUS_MIL_TRANSFER_KEY is required (at least 32 characters) and is not written into backups");
  }
  if (
    env.CUMULUS_MIL_TRANSFER_KEY &&
    (env.CUMULUS_MIL_TRANSFER_KEY === env.CUMULUS_SHARE_SECRET ||
      env.CUMULUS_MIL_TRANSFER_KEY === env.CUMULUS_BOOTSTRAP_TOKEN)
  ) {
    push(reasons, "CUMULUS_MIL_TRANSFER_KEY must differ from the share secret and the bootstrap token");
  }
  if (!env.CUMULUS_KMS_MASTER_KEY) push(reasons, "CUMULUS_KMS_MASTER_KEY is required");

  let maxTokenSeconds = 900;
  if (env.CUMULUS_MIL_MAX_TOKEN_SECONDS) {
    const parsed = Number(env.CUMULUS_MIL_MAX_TOKEN_SECONDS);
    if (!Number.isInteger(parsed) || parsed < 60 || parsed > 3600) {
      push(reasons, "CUMULUS_MIL_MAX_TOKEN_SECONDS must be an integer from 60 to 3600");
    } else {
      maxTokenSeconds = parsed;
    }
  }

  const storageDriver = env.CUMULUS_STORAGE_DRIVER || "filesystem";
  if (storageDriver !== "filesystem" && storageDriver !== "s3") {
    push(reasons, 'CUMULUS_STORAGE_DRIVER must be "filesystem" or "s3"');
  }
  /** @type {{ endpoint: string, region: string, bucket: string, accessKeyId: string, secretAccessKey: string, loopbackOnly: boolean } | null} */
  let s3 = null;
  if (storageDriver === "filesystem" && env.CUMULUS_S3_ENDPOINT) {
    push(reasons, "CUMULUS_S3_ENDPOINT must be unset when the driver is filesystem");
  }
  if (storageDriver === "s3") {
    const endpoint = readUrl(env.CUMULUS_S3_ENDPOINT || "", "CUMULUS_S3_ENDPOINT", reasons);
    if (endpoint && !hostAllowed(endpoint.hostname, policy)) {
      push(reasons, "CUMULUS_S3_ENDPOINT host is outside the enclave");
    }
    if (!env.CUMULUS_S3_BUCKET || !env.CUMULUS_S3_ACCESS_KEY || !env.CUMULUS_S3_SECRET_KEY) {
      push(reasons, "S3 bucket and keys are required when CUMULUS_STORAGE_DRIVER=s3");
    }
    s3 = {
      endpoint: env.CUMULUS_S3_ENDPOINT || "",
      region: env.CUMULUS_S3_REGION || "enclave",
      bucket: env.CUMULUS_S3_BUCKET || "",
      accessKeyId: env.CUMULUS_S3_ACCESS_KEY || "",
      secretAccessKey: env.CUMULUS_S3_SECRET_KEY || "",
      loopbackOnly: false,
    };
  }

  let databaseUrl;
  if (env.DATABASE_URL) {
    const database = readUrl(env.DATABASE_URL, "DATABASE_URL", reasons);
    if (database && !hostAllowed(database.hostname, policy)) {
      push(reasons, "DATABASE_URL host is outside the enclave");
    }
    databaseUrl = env.DATABASE_URL;
  }

  const limits = {
    ...LIMITS,
    pausesWhenInactiveIfSwappedToSupabaseFreePlan: false,
  };
  if (env.CUMULUS_MIL_MAX_FILE_BYTES) {
    const parsed = Number(env.CUMULUS_MIL_MAX_FILE_BYTES);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > LIMITS.maxFileBytes) {
      push(reasons, `CUMULUS_MIL_MAX_FILE_BYTES must be an integer from 1 to ${LIMITS.maxFileBytes}`);
    } else {
      limits.maxFileBytes = parsed;
    }
  }
  if (env.CUMULUS_MIL_PROJECT_BYTES) {
    const parsed = Number(env.CUMULUS_MIL_PROJECT_BYTES);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > LIMITS.projectBytes) {
      push(reasons, `CUMULUS_MIL_PROJECT_BYTES must be an integer from 1 to ${LIMITS.projectBytes}`);
    } else {
      limits.projectBytes = parsed;
    }
  }
  if (limits.defaultTenantBytes > limits.projectBytes) limits.defaultTenantBytes = limits.projectBytes;
  if (limits.maxFileBytes > limits.projectBytes) limits.maxFileBytes = limits.projectBytes;

  let config = null;
  if (root && !isDeniedHost(root)) {
    try {
      config = loadConfig(env);
    } catch (error) {
      push(reasons, error instanceof Error ? error.message : "enclave host config was refused");
    }
  }
  if (config) {
    for (const host of [config.idHost, config.cloudHost, config.driveHost, config.mailHost]) {
      if (!hostAllowed(host, policy)) push(reasons, `host ${host} is outside the enclave`);
    }
    const base = readUrl(config.publicBaseUrl, "CUMULUS_PUBLIC_BASE_URL", reasons);
    if (base) {
      const privateBase = isPrivateIp(base.hostname) || normalizeHost(base.hostname) === "localhost";
      if (base.protocol !== "https:" && !(base.protocol === "http:" && privateBase)) {
        push(reasons, "CUMULUS_PUBLIC_BASE_URL must be https, or http on loopback or a private address");
      }
      if (!hostAllowed(base.hostname, policy)) push(reasons, "CUMULUS_PUBLIC_BASE_URL host is outside the enclave");
    }
    for (const origin of config.corsOrigins) {
      const parsed = readUrl(origin, "CORS origin", reasons);
      if (parsed && !hostAllowed(parsed.hostname, policy)) push(reasons, `CORS origin ${origin} is outside the enclave`);
    }
  }

  if (reasons.length > 0) throw new MilProfileError(reasons);

  const fetchAllow = ["localhost", "127.0.0.1", "::1", ...allowHosts];
  if (s3) {
    try {
      fetchAllow.push(new URL(s3.endpoint).hostname);
    } catch {
      /* already reported */
    }
  }

  return {
    edition: "mil",
    airgap: true,
    region: regionId,
    residency: region.residency,
    role,
    site,
    classification,
    rootDomain: root,
    issuer: issuerUrl.href.replace(/\/+$/, ""),
    audience,
    jwks,
    jwksFile: env.CUMULUS_MIL_JWKS_FILE || "",
    maxTokenSeconds,
    storageDriver,
    s3,
    databaseUrl,
    limits,
    allowHosts,
    fetchAllow,
    bootstrapToken: env.CUMULUS_BOOTSTRAP_TOKEN,
    shareSecret: env.CUMULUS_SHARE_SECRET,
    transferKey: env.CUMULUS_MIL_TRANSFER_KEY,
    config,
    env,
  };
}

export function publicPosture(profile) {
  return {
    edition: "mil",
    airgap: true,
    region: profile.region,
    residency: profile.residency,
    role: profile.role,
    site: profile.site,
    classification: profile.classification,
    storage: profile.storageDriver,
    auth: "local-jwks",
    outbound: "denied",
    rootDomain: profile.rootDomain,
  };
}
