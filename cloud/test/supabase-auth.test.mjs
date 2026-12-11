import assert from "node:assert/strict";
import { test } from "node:test";
import { cidFromSupabasePayload, createKeycloakVerifier } from "../src/auth.mjs";
import { HttpError } from "../src/errors.mjs";

test("supabase cid comes from app_metadata", () => {
  const principal = cidFromSupabasePayload({
    sub: "user-1",
    app_metadata: { cid: "cid_ada" },
  });
  assert.equal(principal.cid, "cid_ada");
  assert.equal(principal.sub, "user-1");
  assert.deepEqual(principal.purposes, ["drive.read", "drive.write", "drive.share"]);
});

test("supabase token without a cid is rejected", () => {
  assert.throws(
    () => cidFromSupabasePayload({ sub: "user-1", app_metadata: {} }),
    (error) => error instanceof HttpError && error.status === 401 && error.code === "InvalidToken",
  );
});

test("keycloak verifier is still the other auth mode", () => {
  assert.equal(typeof createKeycloakVerifier, "function");
});

test("keycloak verifier refuses a token with no expiry", async () => {
  const { SignJWT } = await import("jose");
  const { testKeys, tokenFor, ISSUER, AUDIENCE } = await import("./helpers.mjs");
  const { privateKey, jwks } = await testKeys();
  const verify = createKeycloakVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks });
  const good = await tokenFor(privateKey, "cid_ada", ["drive.read"]);
  assert.equal((await verify(good)).cid, "cid_ada");
  const forever = await new SignJWT({ cid: "cid_ada", purposes: ["drive.read"] })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject("cid_ada")
    .sign(privateKey);
  await assert.rejects(verify(forever), (error) => error instanceof HttpError && error.status === 401);
});
