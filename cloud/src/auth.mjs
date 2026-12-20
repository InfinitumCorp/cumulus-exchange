import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";
import { timingSafeEqual } from "node:crypto";
import { DEFAULT_CID_AUDIENCES } from "./config.mjs";
import { HttpError } from "./errors.mjs";

/**
 * Cumulus://ID (CID) bearer checks, plus the older Keycloak and Supabase JWT modes.
 * People sign in with Cumulus://ID (issuer https://id.cumuluscloud.app/realms/cumulus);
 * `createCidVerifier` is the default. The others stay for existing deployments that set
 * CUMULUS_AUTH_MODE explicitly.
 * InfinitumCorp/eidetic@dfa7d1a was not readable from this environment (repository
 * not found), so this is the contract William named — CID claim, RS256, issuer,
 * audience, expiry, purpose — not a line-level copy of that commit.
 * A CID string by itself is not authentication.
 */

// Cumulus ID mints `cid_<uuid>`; older realms used `cid_<lowercase_word>`.
const CID = /^cid_[a-z0-9_-]{1,64}$/;
const OPAQUE = /^[A-Za-z0-9_-]{20,200}$/;
const ALL_PURPOSES = ["drive.read", "drive.write", "drive.share"];

function headerValue(headers, name) {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

export function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

// A key set we cannot fetch or read is our outage (503), not a bad token (401): clients would
// otherwise sign people out, and /metrics would count an authentication failure.
function guardKeys(keys) {
  return async (header, token) => {
    try {
      return await keys(header, token);
    } catch (error) {
      // These two are about the token's own `kid`.
      if (error?.code === "ERR_JWKS_NO_MATCHING_KEY" || error?.code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") throw error;
      throw new HttpError(503, "ServiceUnavailable", "Sign-in keys could not be loaded");
    }
  };
}

export function cidFromSupabasePayload(payload) {
  const cid = payload?.app_metadata?.cid;
  if (typeof cid !== "string" || !CID.test(cid)) {
    throw new HttpError(401, "InvalidToken", "CID claim is required");
  }
  return {
    cid,
    purposes: [...ALL_PURPOSES],
    sub: typeof payload.sub === "string" ? payload.sub : "",
  };
}

/**
 * Cumulus://ID verifier (the default). Cumulus://ID is an OIDC issuer
 * (`https://id.cumuluscloud.app/realms/cumulus`). Its access tokens are ES256
 * JWTs with `typ: at+jwt`, `sub` = the cid and `aud` = the client id that
 * obtained them; there is no `tenant_id` claim, so the verified `sub` is the
 * tenant.
 *
 * A JWT is checked offline against the issuer's JWKS (signature, `typ`, `iss`,
 * `aud` in `audiences`, `exp`), then the issuer's `/userinfo` is asked whether
 * its session (`sid`) is still live, so sign-out takes effect at once instead of
 * at expiry. `/userinfo` must name the same subject. Opaque tokens from the
 * older `/api/id/token` compatibility route have no signature to check and are
 * accepted only on `/userinfo`'s word. A person owns their own Drive, so a
 * verified cid gets every Drive purpose. Answers are cached for a short time
 * per token so a page of requests is one round trip.
 *
 * `issuer` is configurable (CID_ISSUER) so a mirror can be used.
 */
export function createCidVerifier({
  issuer,
  audiences = DEFAULT_CID_AUDIENCES,
  jwks,
  jwksUrl,
  fetchImpl = fetch,
  cacheMs = 30_000,
  now = () => Date.now(),
}) {
  const base = String(issuer || "").replace(/\/+$/, "");
  if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base)) {
    throw new Error("CID issuer must be an https origin");
  }
  if (!Array.isArray(audiences) || audiences.length === 0) throw new Error("CID audiences are required");
  const oidc = `${base}/protocol/openid-connect`;
  const keys = guardKeys(jwks ? createLocalJWKSet(jwks) : createRemoteJWKSet(new URL(jwksUrl || `${oidc}/certs`)));
  const cache = new Map();

  async function verifySignature(token) {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: base,
        audience: audiences,
        algorithms: ["ES256"],
        typ: "at+jwt",
        requiredClaims: ["sub", "exp"],
        currentDate: new Date(now()),
      }));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(401, "InvalidToken", "Cumulus ID token was rejected");
    }
    if (typeof payload.sub !== "string" || !CID.test(payload.sub)) {
      throw new HttpError(401, "InvalidToken", "CID claim is required");
    }
    return { sub: payload.sub, expMs: Number(payload.exp) * 1000 };
  }

  async function liveSubject(token) {
    let res;
    try {
      res = await fetchImpl(`${oidc}/userinfo`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new HttpError(503, "ServiceUnavailable", "Cumulus ID could not be reached");
    }
    if (res.status === 401 || res.status === 403) {
      cache.delete(token);
      throw new HttpError(401, "InvalidToken", "Cumulus ID token was rejected");
    }
    if (!res.ok) throw new HttpError(503, "ServiceUnavailable", "Cumulus ID could not be reached");
    const profile = await res.json().catch(() => null);
    const sub = typeof profile?.sub === "string" && profile.sub ? profile.sub : profile?.cid;
    if (typeof sub !== "string" || !CID.test(sub)) {
      throw new HttpError(401, "InvalidToken", "CID claim is required");
    }
    return sub;
  }

  async function verifyCid(token) {
    const hit = cache.get(token);
    if (hit && hit.until > now()) return hit.principal;
    const signed = token.split(".").length === 3 ? await verifySignature(token) : null;
    const cid = await liveSubject(token);
    if (signed && signed.sub !== cid) throw new HttpError(401, "InvalidToken", "Cumulus ID token was rejected");
    const principal = { cid, purposes: [...ALL_PURPOSES], sub: cid };
    if (cache.size > 5000) cache.clear();
    // Never trust a cached answer past the token's own expiry.
    const until = signed ? Math.min(now() + cacheMs, signed.expMs) : now() + cacheMs;
    cache.set(token, { principal, until });
    return principal;
  }
  verifyCid.acceptsOpaque = true;
  return verifyCid;
}

/**
 * Node-process Supabase verifier. It still reads app_metadata.cid.
 * The free launch path does not use this verifier. The Edge Function resolves
 * cid from cumulus.identities, and the project-wide access token hook is off.
 */
export function createSupabaseVerifier({ issuer, jwksUrl }) {
  const keys = guardKeys(createRemoteJWKSet(new URL(jwksUrl)));
  return async function verifyJwt(token) {
    let payload;
    try {
      const result = await jwtVerify(token, keys, {
        issuer,
        algorithms: ["ES256", "RS256"],
        // A token with no expiry would be valid forever.
        requiredClaims: ["exp"],
      });
      payload = result.payload;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(401, "InvalidToken", "Supabase token was rejected");
    }
    return cidFromSupabasePayload(payload);
  };
}

export function createKeycloakVerifier({ issuer, audience, jwks, jwksUrl }) {
  const keys = guardKeys(jwksUrl ? createRemoteJWKSet(new URL(jwksUrl)) : createLocalJWKSet(jwks));
  return async function verifyJwt(token) {
    let payload;
    try {
      const result = await jwtVerify(token, keys, {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp"],
      });
      payload = result.payload;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(401, "InvalidToken", "Keycloak token was rejected");
    }
    if (typeof payload.cid !== "string" || !CID.test(payload.cid)) {
      throw new HttpError(401, "InvalidToken", "CID claim is required");
    }
    const purposes = Array.isArray(payload.purposes) ? payload.purposes.filter((item) => typeof item === "string") : [];
    return { cid: payload.cid, purposes, sub: typeof payload.sub === "string" ? payload.sub : "" };
  };
}

export async function authenticate(req, { verifier, bootstrapToken, allowBootstrap }) {
  const header = headerValue(req.headers, "authorization");
  // The auth scheme is case-insensitive (RFC 7235), so "bearer <token>" is as valid as "Bearer <token>".
  if (typeof header !== "string" || !/^bearer /i.test(header)) {
    throw new HttpError(401, "AccessDenied", "Missing bearer token");
  }
  const token = header.slice("Bearer ".length).trim();
  // An unset or short bootstrap token never matches: String(undefined) would otherwise let the
  // literal "undefined" create tenants on a server started without CUMULUS_BOOTSTRAP_TOKEN.
  const bootstrapUsable = typeof bootstrapToken === "string" && bootstrapToken.length >= 16;
  if (allowBootstrap && bootstrapUsable && token.split(".").length !== 3 && safeEqual(token, bootstrapToken)) {
    return { kind: "bootstrap" };
  }
  if (token.split(".").length === 3 || (verifier.acceptsOpaque && OPAQUE.test(token))) {
    const principal = await verifier(token);
    const hinted = headerValue(req.headers, "x-cumulus-tenant");
    return { kind: "user", ...principal, hintedTenant: hinted || null };
  }
  throw new HttpError(401, "InvalidToken", "Credential was rejected");
}

/**
 * What each Drive purpose may do. The Supabase Edge Function keeps the same
 * map (supabase/functions/drive/parity.ts PURPOSE_ACTIONS); a test holds them equal.
 */
export const PURPOSE_ACTIONS = Object.freeze({
  "drive.read": Object.freeze(["object.get", "object.list", "usage.get", "parity.read"]),
  "drive.write": Object.freeze(["object.get", "object.list", "object.put", "object.delete", "usage.get", "parity.read", "parity.write"]),
  "drive.share": Object.freeze(["share.create", "share.revoke", "object.get", "object.list", "parity.read"]),
});

export function requirePurpose(principal, purpose, action) {
  if (!principal || principal.kind !== "user") {
    throw new HttpError(403, "AccessDenied", "Access denied");
  }
  if (!purpose) throw new HttpError(403, "PurposeRequired", "x-cumulus-purpose is required");
  if (!principal.purposes.includes(purpose)) {
    throw new HttpError(403, "AccessDenied", "Purpose is not granted on this CID");
  }
  const actions = Object.hasOwn(PURPOSE_ACTIONS, purpose) ? PURPOSE_ACTIONS[purpose] : [];
  if (!actions.includes(action)) {
    throw new HttpError(403, "AccessDenied", "Purpose does not allow this action");
  }
}
