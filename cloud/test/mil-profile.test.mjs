import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { loadMilProfile, MilProfileError } from "../mil/profile.mjs";

const jwks = { keys: [{ kty: "RSA", n: "AQAB", e: "AQAB", alg: "RS256", kid: "k1", use: "sig" }] };

function env(overrides = {}) {
  return {
    CUMULUS_EDITION: "mil",
    CUMULUS_MIL_AIRGAP: "1",
    CUMULUS_MIL_REGION: "gov-east",
    CUMULUS_MIL_ROLE: "region",
    CUMULUS_MIL_CLASSIFICATION: "cui",
    CUMULUS_ROOT_DOMAIN: "gov.example.test",
    CUMULUS_MIL_ISSUER: "https://id.gov.example.test/realms/mil",
    CUMULUS_MIL_AUDIENCE: "mil-drive",
    CUMULUS_PUBLIC_BASE_URL: "https://drive.gov.example.test",
    CUMULUS_CORS_ORIGINS: "https://drive.gov.example.test",
    CUMULUS_KMS_MASTER_KEY: randomBytes(32).toString("base64"),
    CUMULUS_BOOTSTRAP_TOKEN: "bootstrap-token-value",
    CUMULUS_SHARE_SECRET: "share-secret-value-01",
    CUMULUS_MIL_TRANSFER_KEY: "transfer-key-value-32characters!!",
    CUMULUS_MIL_JWKS_JSON: JSON.stringify(jwks),
    ...overrides,
  };
}

function reasonsFor(overrides, input) {
  try {
    loadMilProfile(env(overrides), input);
  } catch (error) {
    assert.ok(error instanceof MilProfileError);
    return error.reasons.join("\n");
  }
  assert.fail("expected the profile to be refused");
}

test("a valid region profile defaults the site, token lifetime and storage driver", () => {
  const profile = loadMilProfile(env());
  assert.equal(profile.site, "region");
  assert.equal(profile.maxTokenSeconds, 900);
  assert.equal(profile.storageDriver, "filesystem");
  assert.equal(profile.s3, null);
});

test("an edge node must name a valid lowercase site", () => {
  assert.match(reasonsFor({ CUMULUS_MIL_ROLE: "edge" }), /CUMULUS_MIL_SITE/);
  assert.match(reasonsFor({ CUMULUS_MIL_ROLE: "edge", CUMULUS_MIL_SITE: "Edge_1" }), /CUMULUS_MIL_SITE/);
  assert.equal(loadMilProfile(env({ CUMULUS_MIL_ROLE: "edge", CUMULUS_MIL_SITE: "edge-1" })).site, "edge-1");
  assert.match(reasonsFor({ CUMULUS_MIL_ROLE: "sidecar" }), /"region" or "edge"/);
});

test("region and classification must be known values", () => {
  assert.match(reasonsFor({ CUMULUS_MIL_REGION: "toString" }), /CUMULUS_MIL_REGION/);
  assert.match(reasonsFor({ CUMULUS_MIL_CLASSIFICATION: "secret" }), /CUMULUS_MIL_CLASSIFICATION/);
});

test("token lifetime is bounded to 60..3600 whole seconds", () => {
  assert.equal(loadMilProfile(env({ CUMULUS_MIL_MAX_TOKEN_SECONDS: "60" })).maxTokenSeconds, 60);
  assert.equal(loadMilProfile(env({ CUMULUS_MIL_MAX_TOKEN_SECONDS: "3600" })).maxTokenSeconds, 3600);
  for (const bad of ["59", "3601", "90.5", "abc"]) {
    assert.match(reasonsFor({ CUMULUS_MIL_MAX_TOKEN_SECONDS: bad }), /MAX_TOKEN_SECONDS/, bad);
  }
});

test("the JWKS must be small, valid JSON, public and asymmetric", () => {
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: "not json" }), /not JSON/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [] }) }), /at least one key/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [null] }) }), /not an object/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [{ kty: "oct", k: "x" }] }) }), /symmetric/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [{ kty: "RSA", alg: "none" }] }) }), /none/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: "x".repeat(65 * 1024) }), /larger than 64 KiB/);
  assert.match(reasonsFor({ CUMULUS_MIL_JWKS_JSON: "" }), /local public JWKS is required/);
  assert.equal(loadMilProfile(env({ CUMULUS_MIL_JWKS_JSON: "" }), { jwksText: JSON.stringify(jwks) }).jwks.keys.length, 1);
});

test("the audience is exact and the issuer scheme is enforced", () => {
  assert.match(reasonsFor({ CUMULUS_MIL_AUDIENCE: "mil-*" }), /no wildcard/);
  assert.match(reasonsFor({ CUMULUS_MIL_AUDIENCE: "" }), /no wildcard/);
  assert.match(reasonsFor({ CUMULUS_MIL_AUDIENCE: "https://evil.example.com/" }), /AUDIENCE host is outside/);
  assert.match(reasonsFor({ CUMULUS_MIL_ISSUER: "http://id.gov.example.test/realms/mil" }), /must be https/);
  assert.match(reasonsFor({ CUMULUS_MIL_ISSUER: "not a url" }), /ISSUER is not a URL/);
  assert.match(reasonsFor({ CUMULUS_MIL_ISSUER: "https://id.evil.example.com/" }), /ISSUER host is outside/);
});

test("short secrets, and a missing KMS key, are refused", () => {
  assert.match(reasonsFor({ CUMULUS_BOOTSTRAP_TOKEN: "short" }), /CUMULUS_BOOTSTRAP_TOKEN is required/);
  assert.match(reasonsFor({ CUMULUS_SHARE_SECRET: "" }), /CUMULUS_SHARE_SECRET is required/);
  assert.match(reasonsFor({ CUMULUS_MIL_TRANSFER_KEY: "too-short" }), /at least 32/);
  assert.match(reasonsFor({ CUMULUS_KMS_MASTER_KEY: "" }), /CUMULUS_KMS_MASTER_KEY is required/);
});

test("storage driver rules: filesystem forbids an S3 endpoint, s3 needs an enclave endpoint and keys", () => {
  assert.match(reasonsFor({ CUMULUS_STORAGE_DRIVER: "gcs" }), /"filesystem" or "s3"/);
  assert.match(reasonsFor({ CUMULUS_S3_ENDPOINT: "https://s3.gov.example.test" }), /must be unset/);
  assert.match(reasonsFor({ CUMULUS_STORAGE_DRIVER: "s3", CUMULUS_S3_ENDPOINT: "https://s3.gov.example.test" }), /bucket and keys/i);
  assert.match(
    reasonsFor({
      CUMULUS_STORAGE_DRIVER: "s3",
      CUMULUS_S3_ENDPOINT: "https://s3.amazonaws.com",
      CUMULUS_S3_BUCKET: "b",
      CUMULUS_S3_ACCESS_KEY: "a",
      CUMULUS_S3_SECRET_KEY: "s",
    }),
    /S3_ENDPOINT host is outside/,
  );
  const profile = loadMilProfile(
    env({
      CUMULUS_STORAGE_DRIVER: "s3",
      CUMULUS_S3_ENDPOINT: "https://s3.gov.example.test",
      CUMULUS_S3_BUCKET: "b",
      CUMULUS_S3_ACCESS_KEY: "a",
      CUMULUS_S3_SECRET_KEY: "s",
    }),
  );
  assert.equal(profile.s3.region, "enclave");
  assert.ok(profile.fetchAllow.includes("s3.gov.example.test"));
});

test("DATABASE_URL must point inside the enclave", () => {
  assert.match(reasonsFor({ DATABASE_URL: "postgres://u:p@db.evil.example.com/x" }), /DATABASE_URL host is outside/);
  assert.equal(loadMilProfile(env({ DATABASE_URL: "postgres://u:p@db.gov.example.test/x" })).databaseUrl, "postgres://u:p@db.gov.example.test/x");
});

test("file and project size overrides are validated and kept consistent", () => {
  assert.match(reasonsFor({ CUMULUS_MIL_MAX_FILE_BYTES: "0" }), /MAX_FILE_BYTES/);
  assert.match(reasonsFor({ CUMULUS_MIL_PROJECT_BYTES: "1.5" }), /PROJECT_BYTES/);
  const profile = loadMilProfile(env({ CUMULUS_MIL_PROJECT_BYTES: "1000" }));
  assert.equal(profile.limits.projectBytes, 1000);
  assert.ok(profile.limits.maxFileBytes <= 1000);
  assert.ok(profile.limits.defaultTenantBytes <= 1000);
});

test("every problem is reported at once", () => {
  const reasons = reasonsFor({ CUMULUS_MIL_REGION: "", CUMULUS_MIL_ROLE: "", CUMULUS_MIL_CLASSIFICATION: "" }).split("\n");
  assert.ok(reasons.length >= 3);
});
