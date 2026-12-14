import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT, createRemoteJWKSet, generateKeyPair, jwtVerify } from "jose";
import { createCidVerifier, createKeycloakVerifier, createSupabaseVerifier } from "../src/auth.mjs";
import { CidError, createCidVerifier as createEdgeCidVerifier } from "../supabase/functions/drive/cid.ts";
import { AUDIENCE, ISSUER, call, fixture, listen, tokenFor } from "./helpers.mjs";

const CID_ISSUER = "https://id.cumuluscloud.app/realms/cumulus";

async function brokenJwks(t) {
  const server = await listen((req, res) => {
    res.writeHead(500);
    res.end("down");
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.port}/certs`;
}

function sign(privateKey, alg, issuer, audience) {
  return new SignJWT({ cid: "cid_alpha" })
    .setProtectedHeader({ alg, kid: "k1", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("cid_alpha")
    .setExpirationTime("5m")
    .sign(privateKey);
}

test("an unreachable key set is a 503, not a rejected token", async (t) => {
  const jwksUrl = await brokenJwks(t);
  const unavailable = (error) => error.status === 503 && error.code === "ServiceUnavailable";
  const es = (await generateKeyPair("ES256")).privateKey;
  const rs = (await generateKeyPair("RS256")).privateKey;
  const cidToken = await sign(es, "ES256", CID_ISSUER, "cumulus-cloud");
  const fetchImpl = async () => assert.fail("userinfo must not be asked");

  await assert.rejects(createCidVerifier({ issuer: CID_ISSUER, jwksUrl, fetchImpl })(cidToken), unavailable);
  await assert.rejects(createSupabaseVerifier({ issuer: ISSUER, jwksUrl })(await sign(es, "ES256", ISSUER, AUDIENCE)), unavailable);
  await assert.rejects(
    createKeycloakVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUrl })(await sign(rs, "RS256", ISSUER, AUDIENCE)),
    unavailable,
  );
  const edge = createEdgeCidVerifier({
    issuer: CID_ISSUER,
    audiences: ["cumulus-cloud"],
    keys: createRemoteJWKSet(new URL(jwksUrl)),
    jwtVerify,
    fetchImpl,
  });
  await assert.rejects(edge(cidToken), (error) => error instanceof CidError && unavailable(error));
});

test("only rejected credentials count as authentication failures", async (t) => {
  const fx = await fixture(t);
  const failures = () => Number(/^cumulus_auth_failures_total (\d+)$/m.exec(fx.app.metrics.render())[1]);

  // A server fault is a 500 but nobody's credential was refused.
  fx.app.drive.openShare = async () => {
    throw new Error("disk gone");
  };
  assert.equal((await call(fx.port, { path: "/v1/shared" })).status, 500);
  assert.equal(failures(), 0);

  const bad = await call(fx.port, { path: "/v1/usage", headers: { authorization: "Bearer nope" } });
  assert.equal(bad.status, 401);
  assert.equal(failures(), 1);

  const stranger = await tokenFor((await generateKeyPair("RS256")).privateKey, "cid_alpha", ["drive.read"]);
  const forged = await call(fx.port, { path: "/v1/usage", headers: { authorization: `Bearer ${stranger}` } });
  assert.equal(forged.status, 401);
  assert.equal(failures(), 2);
});
