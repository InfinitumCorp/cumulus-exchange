/**
 * Offline bearer check for the MIL edition. The key set is local. This verifier
 * does not take a fetch implementation and does not call userinfo.
 */

import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { HttpError } from "../src/errors.mjs";

const CID = /^cid_[a-z0-9_-]{1,64}$/;
const PURPOSES = ["drive.read", "drive.write", "drive.share"];

export function createMilVerifier({ issuer, audience, jwks, maxTokenSeconds = 900, now = () => Date.now() }) {
  if (!jwks?.keys?.length) throw new Error("MIL verifier requires a local public JWKS");
  const base = String(issuer || "").replace(/\/+$/, "");
  if (!base) throw new Error("MIL issuer is required");
  if (!audience) throw new Error("MIL audience is required");
  const keys = createLocalJWKSet(jwks);

  return async function verifyMil(token) {
    let header;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new HttpError(401, "InvalidToken", "MIL token was rejected");
    }
    if (header.jku || header.x5u || header.jwk) {
      throw new HttpError(401, "InvalidToken", "MIL token was rejected");
    }
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: base,
        audience,
        algorithms: ["RS256", "ES256"],
        requiredClaims: ["exp", "iat", "cid", "sub"],
        clockTolerance: 5,
        currentDate: new Date(now()),
      }));
    } catch {
      throw new HttpError(401, "InvalidToken", "MIL token was rejected");
    }
    if (typeof payload.cid !== "string" || !CID.test(payload.cid)) {
      throw new HttpError(401, "InvalidToken", "CID claim is required");
    }
    if (payload.sub !== payload.cid) throw new HttpError(401, "InvalidToken", "MIL token was rejected");
    if (typeof payload.iat !== "number" || typeof payload.exp !== "number" || payload.exp - payload.iat > maxTokenSeconds) {
      throw new HttpError(401, "InvalidToken", "MIL token lifetime was rejected");
    }
    const purposes = Array.isArray(payload.purposes) ? payload.purposes.filter((item) => PURPOSES.includes(item)) : [];
    if (purposes.length === 0 || purposes.length !== (Array.isArray(payload.purposes) ? payload.purposes.length : 0)) {
      throw new HttpError(403, "AccessDenied", "Purpose is not granted on this CID");
    }
    return { cid: payload.cid, purposes, sub: payload.cid };
  };
}
