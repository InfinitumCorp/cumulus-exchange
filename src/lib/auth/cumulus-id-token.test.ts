import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { SignJWT, createLocalJWKSet, exportJWK } from "jose";
import { cidJwks, verifyCidIdToken } from "./cumulus-id-token.server.ts";

const config = { issuer: "https://id.example.test/realms/cid", clientId: "client-1" };

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = { ...(await exportJWK(publicKey)), alg: "ES256", use: "sig", kid: "k1" };
const keys = createLocalJWKSet({ keys: [jwk] });

async function sign(
  claims: Record<string, unknown> = {},
  o: { iss?: string; aud?: string | string[]; typ?: string; exp?: number } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: "user-1", ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "k1", ...(o.typ ? { typ: o.typ } : {}) })
    .setIssuer(o.iss ?? config.issuer)
    .setAudience(o.aud ?? config.clientId)
    .setIssuedAt(now)
    .setExpirationTime(o.exp ?? now + 300)
    .sign(privateKey);
}

describe("verifyCidIdToken", () => {
  it("returns the mapped claims for a valid token and drops non-string values", async () => {
    const token = await sign({ cid: "c1", name: "Ada", email: "a@x.test", email_verified: true, handle: "" , username: 5 });
    const claims = await verifyCidIdToken(config, token, { keys });
    assert.equal(claims.sub, "user-1");
    assert.equal(claims.cid, "c1");
    assert.equal(claims.name, "Ada");
    assert.equal(claims.email_verified, true);
    assert.equal(claims.handle, undefined);
    assert.equal(claims.username, undefined);
  });

  it("rejects a wrong issuer, wrong audience, and expired token", async () => {
    await assert.rejects(verifyCidIdToken(config, await sign({}, { iss: "https://evil.test" }), { keys }));
    await assert.rejects(verifyCidIdToken(config, await sign({}, { aud: "other" }), { keys }));
    const expired = await sign({}, { exp: Math.floor(Date.now() / 1000) - 3600 });
    await assert.rejects(verifyCidIdToken(config, expired, { keys }));
  });

  it("rejects access tokens (typ at+jwt)", async () => {
    await assert.rejects(verifyCidIdToken(config, await sign({}, { typ: "at+jwt" }), { keys }), /access token/);
  });

  it("checks the nonce only when one is expected", async () => {
    const token = await sign({ nonce: "n1" });
    await verifyCidIdToken(config, token, { keys, nonce: "n1" });
    await assert.rejects(verifyCidIdToken(config, token, { keys, nonce: "n2" }), /nonce/);
    await verifyCidIdToken(config, token, { keys });
  });

  it("enforces azp for multiple audiences and whenever azp is present", async () => {
    await assert.rejects(
      verifyCidIdToken(config, await sign({}, { aud: [config.clientId, "other"] }), { keys }),
      /another client/,
    );
    await verifyCidIdToken(config, await sign({ azp: config.clientId }, { aud: [config.clientId, "other"] }), { keys });
    await assert.rejects(verifyCidIdToken(config, await sign({ azp: "other" }), { keys }), /another client/);
  });

  it("rejects a token signed by an unknown key", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const now = Math.floor(Date.now() / 1000);
    const forged = await new SignJWT({ sub: "user-1" })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(config.issuer).setAudience(config.clientId).setIssuedAt(now).setExpirationTime(now + 300)
      .sign(other);
    await assert.rejects(verifyCidIdToken(config, forged, { keys }));
  });

  it("pins ES256: rejects HS256 and ES384 tokens even with a matching kid", async () => {
    const now = Math.floor(Date.now() / 1000);
    const hs = await new SignJWT({ sub: "user-1" })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuer(config.issuer).setAudience(config.clientId).setIssuedAt(now).setExpirationTime(now + 300)
      .sign(new TextEncoder().encode("0123456789abcdef0123456789abcdef"));
    await assert.rejects(verifyCidIdToken(config, hs, { keys }));
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" });
    const es384 = await new SignJWT({ sub: "user-1" })
      .setProtectedHeader({ alg: "ES384", kid: "k1" })
      .setIssuer(config.issuer).setAudience(config.clientId).setIssuedAt(now).setExpirationTime(now + 300)
      .sign(p384.privateKey);
    await assert.rejects(verifyCidIdToken(config, es384, { keys }));
  });

  it("rejects tokens with a missing or empty subject, or without iat", async () => {
    await assert.rejects(verifyCidIdToken(config, await sign({ sub: undefined }), { keys }));
    await assert.rejects(verifyCidIdToken(config, await sign({ sub: "" }), { keys }), /subject/);
    const now = Math.floor(Date.now() / 1000);
    const noIat = await new SignJWT({ sub: "user-1" })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(config.issuer).setAudience(config.clientId).setExpirationTime(now + 300)
      .sign(privateKey);
    await assert.rejects(verifyCidIdToken(config, noIat, { keys }));
  });

  it("honours currentDate when judging expiry", async () => {
    const token = await sign({}, { exp: Math.floor(Date.now() / 1000) + 60 });
    await assert.rejects(
      verifyCidIdToken(config, token, { keys, currentDate: new Date(Date.now() + 3600_000) }),
    );
  });

  it("caches one JWKS resolver per issuer", () => {
    assert.equal(cidJwks(config.issuer), cidJwks(config.issuer));
    assert.notEqual(cidJwks(config.issuer), cidJwks("https://other.example.test/realms/cid"));
  });
});
