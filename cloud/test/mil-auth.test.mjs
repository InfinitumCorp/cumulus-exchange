import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createMilVerifier } from "../mil/auth.mjs";

const ISS = "https://id.gov.example.test/realms/mil";
const AUD = "mil-drive";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "k1", use: "sig" };
const jwks = { keys: [jwk] };
const verifier = createMilVerifier({ issuer: `${ISS}/`, audience: AUD, jwks });

function sign({ claims = {}, sub = "cid_a", iss = ISS, aud = AUD, exp = "5m" } = {}) {
  return new SignJWT({ cid: "cid_a", purposes: ["drive.read"], ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(privateKey);
}

test("constructor requires jwks, issuer and audience", () => {
  assert.throws(() => createMilVerifier({ issuer: ISS, audience: AUD, jwks: { keys: [] } }), /JWKS/);
  assert.throws(() => createMilVerifier({ issuer: "", audience: AUD, jwks }), /issuer/);
  assert.throws(() => createMilVerifier({ issuer: ISS, jwks }), /audience/);
});

test("accepts a valid token and tolerates a trailing slash on the issuer", async () => {
  assert.deepEqual(await verifier(await sign()), { cid: "cid_a", purposes: ["drive.read"], sub: "cid_a" });
});

test("rejects garbage, wrong issuer, wrong audience and expired tokens", async () => {
  await assert.rejects(verifier("not-a-jwt"), /rejected/);
  await assert.rejects(async () => verifier(await sign({ iss: "https://evil.test" })), /rejected/);
  await assert.rejects(async () => verifier(await sign({ aud: "other" })), /rejected/);
  const expired = createMilVerifier({ issuer: ISS, audience: AUD, jwks, now: () => Date.now() + 3_600_000 });
  await assert.rejects(async () => expired(await sign()), /rejected/);
});

test("rejects malformed CID and sub/cid mismatch", async () => {
  await assert.rejects(async () => verifier(await sign({ claims: { cid: "CID_BAD!" }, sub: "CID_BAD!" })), /CID claim/);
  await assert.rejects(async () => verifier(await sign({ sub: "cid_other" })), /rejected/);
});

test("rejects missing, empty or partially unknown purposes with 403", async () => {
  for (const purposes of [undefined, [], "drive.read", ["drive.read", "admin"]]) {
    await assert.rejects(
      async () => verifier(await sign({ claims: { purposes } })),
      (e) => /granted/.test(e.message),
    );
  }
});
