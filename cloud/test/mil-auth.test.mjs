import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createMilVerifier } from "../mil/auth.mjs";

const ISS = "https://id.enclave.local/realm";
const AUD = "cumulus-mil";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const jwks = { keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "k1" }] };

async function sign(claims = {}, { key = privateKey, lifetime = 300, alg = "RS256", iss = ISS, aud = AUD } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = { cid: "cid_alpha", sub: "cid_alpha", purposes: ["drive.read"], ...claims };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return new SignJWT(body)
    .setProtectedHeader({ alg, kid: "k1" })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt(now)
    .setExpirationTime(now + lifetime)
    .sign(key);
}

const verifier = () => createMilVerifier({ issuer: ISS + "//", audience: AUD, jwks });

test("constructor requires jwks, issuer and audience", () => {
  assert.throws(() => createMilVerifier({ issuer: ISS, audience: AUD, jwks: { keys: [] } }), /JWKS/);
  assert.throws(() => createMilVerifier({ issuer: ISS, audience: AUD }), /JWKS/);
  assert.throws(() => createMilVerifier({ issuer: "", audience: AUD, jwks }), /issuer/);
  assert.throws(() => createMilVerifier({ issuer: ISS, audience: "", jwks }), /audience/);
});

test("accepts a valid token; trailing slashes on issuer are ignored", async () => {
  assert.deepEqual(await verifier()(await sign()), { cid: "cid_alpha", purposes: ["drive.read"], sub: "cid_alpha" });
});

test("rejects garbage, wrong signer, wrong issuer and wrong audience with 401", async () => {
  const v = verifier();
  for (const token of ["", "nope", await sign({}, { key: other.privateKey }), await sign({}, { iss: "https://evil" }), await sign({}, { aud: "x" })]) {
    await assert.rejects(v(token), (e) => e.status === 401 || e.statusCode === 401);
  }
});

test("rejects bad cid shapes and sub/cid mismatch", async () => {
  const v = verifier();
  await assert.rejects(v(await sign({ cid: "alpha", sub: "alpha" })), /CID/);
  await assert.rejects(v(await sign({ cid: "cid_UPPER", sub: "cid_UPPER" })), /CID/);
  await assert.rejects(v(await sign({ sub: "cid_beta" })), /rejected/);
  await assert.rejects(v(await sign({ cid: undefined })), /rejected/);
});

test("rejects empty, missing and mixed-unknown purposes with 403", async () => {
  const v = verifier();
  for (const purposes of [[], undefined, "drive.read", ["drive.read", "admin"]]) {
    await assert.rejects(v(await sign({ purposes })), (e) => /Purpose/.test(e.message));
  }
});

test("maxTokenSeconds bounds lifetime and now() controls expiry", async () => {
  const v = createMilVerifier({ issuer: ISS, audience: AUD, jwks, maxTokenSeconds: 60 });
  await assert.rejects(v(await sign({}, { lifetime: 120 })), /lifetime/);
  assert.equal((await v(await sign({}, { lifetime: 60 }))).cid, "cid_alpha");
  const late = createMilVerifier({ issuer: ISS, audience: AUD, jwks, now: () => Date.now() + 3600_000 });
  await assert.rejects(late(await sign()), /rejected/);
});
