import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { randomBytes } from "node:crypto";
import { call, createTenant, fixture, listen } from "./helpers.mjs";
import { LIMITS } from "../src/limits.mjs";
import { createMilVerifier } from "../mil/auth.mjs";
import { installAirgapFetch } from "../mil/net.mjs";
import { loadMilProfile, MilProfileError, publicPosture } from "../mil/profile.mjs";
import { createMilServer } from "../mil/server.mjs";

const cloudRoot = fileURLToPath(new URL("..", import.meta.url));
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = await exportJWK(publicKey);
jwk.alg = "RS256";
jwk.kid = "mil-1";
jwk.use = "sig";
const jwks = { keys: [jwk] };
const masterKey = randomBytes(32);

function milEnv(overrides = {}) {
  return {
    CUMULUS_EDITION: "mil",
    CUMULUS_MIL_AIRGAP: "1",
    CUMULUS_MIL_REGION: "gov-east",
    CUMULUS_MIL_ROLE: "region",
    CUMULUS_MIL_SITE: "region",
    CUMULUS_MIL_CLASSIFICATION: "cui",
    CUMULUS_ROOT_DOMAIN: "gov.example.test",
    CUMULUS_MIL_ISSUER: "https://id.gov.example.test/realms/mil",
    CUMULUS_MIL_AUDIENCE: "mil-drive",
    CUMULUS_PUBLIC_BASE_URL: "https://drive.gov.example.test",
    CUMULUS_CORS_ORIGINS: "https://drive.gov.example.test",
    CUMULUS_KMS_MASTER_KEY: masterKey.toString("base64"),
    CUMULUS_BOOTSTRAP_TOKEN: "bootstrap-token-value",
    CUMULUS_SHARE_SECRET: "share-secret-value-01",
    CUMULUS_MIL_TRANSFER_KEY: "transfer-key-value-32characters!!",
    CUMULUS_STORAGE_DRIVER: "filesystem",
    CUMULUS_MIL_JWKS_JSON: JSON.stringify(jwks),
    ...overrides,
  };
}

function run(script, env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: cloudRoot,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr, child }));
  });
}

async function sign(claims, { lifetime = "5m", header = {} } = {}) {
  const profile = loadMilProfile(milEnv());
  return new SignJWT({ cid: "cid_alpha", purposes: ["drive.read", "drive.write"], ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "mil-1", ...header })
    .setIssuer(profile.issuer)
    .setAudience(profile.audience)
    .setSubject(claims.sub || claims.cid || "cid_alpha")
    .setIssuedAt()
    .setExpirationTime(lifetime)
    .sign(privateKey);
}

test("commercial healthz does not advertise the MIL edition", async (t) => {
  const fx = await fixture(t, LIMITS);
  const health = await call(fx.port, { path: "/healthz" });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body.toString("utf8")), { ok: true, service: "cumulus-drive" });
  const source = await readFile(path.join(cloudRoot, "src/main.mjs"), "utf8");
  assert.equal(source.includes("CUMULUS_MIL"), false);
  assert.equal(source.includes("mil/"), false);
});

test("profile refuses commercial hosts, phone-home switches, and a forward edge in gov-isolated", () => {
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_EDITION: "cloud" })), MilProfileError);
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_MIL_AIRGAP: "true" })), /AIRGAP/);
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_ROOT_DOMAIN: "cumuluscloud.app" })), /public SaaS/);
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_AUTH_MODE: "cid" })), /userinfo/);
  assert.throws(() => loadMilProfile(milEnv({ CID_ISSUER: "https://id.gov.example.test/realms/mil" })), /CID_ISSUER/);
  assert.throws(() => loadMilProfile(milEnv({ INFINITUM_GEO_ENABLED: "1" })), /Geo datasets/);
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_ALLOW_SUPABASE: "I-understand-this-touches-prod" })), /ALLOW_SUPABASE/);
  assert.throws(
    () =>
      loadMilProfile(
        milEnv({
          DATABASE_URL: "postgres://u:p@db.ivqiskeziohbbtkcvlun.supabase.co:5432/postgres",
        }),
      ),
    /outside the enclave/,
  );
  assert.throws(
    () =>
      loadMilProfile(
        milEnv({
          CUMULUS_STORAGE_DRIVER: "s3",
          CUMULUS_S3_ENDPOINT: "https://s3.amazonaws.com",
          CUMULUS_S3_BUCKET: "drive",
          CUMULUS_S3_ACCESS_KEY: "test-access",
          CUMULUS_S3_SECRET_KEY: "test-secret",
        }),
      ),
    /outside the enclave/,
  );
  assert.throws(
    () => loadMilProfile(milEnv({ CUMULUS_MIL_REGION: "gov-isolated", CUMULUS_MIL_ROLE: "edge", CUMULUS_MIL_SITE: "edge-1" })),
    /does not host a forward edge/,
  );
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [{ ...jwk, d: "c2VjcmV0" }] }) })), /public/);
  assert.throws(() => loadMilProfile(milEnv({ CUMULUS_MIL_TRANSFER_KEY: "share-secret-value-01" })), /must differ/);
});

test("edge profile stays inside the enclave and publishes no secrets", () => {
  const profile = loadMilProfile(
    milEnv({
      CUMULUS_MIL_ROLE: "edge",
      CUMULUS_MIL_SITE: "edge-1",
      CUMULUS_MIL_ALLOW_HOSTS: "postgres",
      DATABASE_URL: "postgres://cumulus:local-only@postgres:5432/cumulus",
    }),
  );
  assert.equal(profile.role, "edge");
  assert.equal(profile.residency, "sovereign-east");
  assert.equal(profile.limits.pausesWhenInactiveIfSwappedToSupabaseFreePlan, false);
  assert.equal(LIMITS.pausesWhenInactiveIfSwappedToSupabaseFreePlan, true);
  const smaller = loadMilProfile(milEnv({ CUMULUS_MIL_PROJECT_BYTES: "1000" }));
  assert.equal(smaller.limits.projectBytes, 1000);
  assert.equal(smaller.limits.defaultTenantBytes, 1000);
  assert.equal(smaller.limits.maxFileBytes, 1000);
  assert.equal(LIMITS.projectBytes, 1_000_000_000);
  const posture = publicPosture(profile);
  assert.equal(posture.edition, "mil");
  assert.equal(posture.outbound, "denied");
  assert.equal(JSON.stringify(posture).includes("transfer"), false);
  assert.equal(JSON.stringify(posture).includes(profile.transferKey), false);
});

test("verifier accepts a short-lived local token and rejects phone-home shapes", async () => {
  const profile = loadMilProfile(milEnv());
  const verifier = createMilVerifier({
    issuer: profile.issuer,
    audience: profile.audience,
    jwks,
    maxTokenSeconds: profile.maxTokenSeconds,
  });
  const token = await sign({});
  const principal = await verifier(token);
  assert.equal(principal.cid, "cid_alpha");
  assert.deepEqual(principal.purposes, ["drive.read", "drive.write"]);
  await assert.rejects(async () => verifier(await sign({}, { lifetime: "2h" })), /lifetime/);
  await assert.rejects(
    async () => verifier(await sign({}, { header: { jku: "https://id.cumuluscloud.app/jwks" } })),
    /rejected/,
  );
  await assert.rejects(async () => verifier(await sign({ purposes: ["drive.read", "admin"] })), /Purpose/);
  const restore = installAirgapFetch(profile.fetchAllow);
  try {
    await assert.rejects(fetch("https://id.cumuluscloud.app/protocol/openid-connect/userinfo"), /air-gap refused outbound/);
    assert.equal((await verifier(token)).cid, "cid_alpha");
  } finally {
    restore();
  }
});

test("MIL drive stores an object and reports the edition", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-"));
  const profile = loadMilProfile(milEnv());
  const app = await createMilServer({
    profile,
    masterKey,
    sqlitePath: path.join(dir, "drive.sqlite"),
    blobsDir: path.join(dir, "blobs"),
  });
  const httpServer = await listen(app.handle);
  t.after(async () => {
    await httpServer.close();
    await app.close();
  });
  const health = await call(httpServer.port, { path: "/healthz" });
  const body = JSON.parse(health.body.toString("utf8"));
  assert.equal(body.ok, true);
  assert.equal(body.service, "cumulus-drive");
  assert.equal(body.edition, "mil");
  assert.equal(body.airgap, true);
  assert.equal(body.region, "gov-east");
  const edition = await call(httpServer.port, { path: "/v1/edition" });
  assert.equal(JSON.parse(edition.body.toString("utf8")).auth, "local-jwks");
  const created = await createTenant(httpServer.port, profile.bootstrapToken, { name: "alpha", cid: "cid_alpha" });
  assert.equal(created.status, 201);
  const token = await sign({});
  const put = await call(httpServer.port, {
    method: "PUT",
    path: "/v1/objects/photos/note.txt",
    headers: {
      authorization: `Bearer ${token}`,
      "x-cumulus-purpose": "drive.write",
      "content-type": "text/plain",
    },
    body: Buffer.from("enclave"),
  });
  assert.equal(put.status, 200, put.body.toString("utf8"));
  const got = await call(httpServer.port, {
    path: "/v1/objects/photos/note.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(got.status, 200);
  assert.equal(got.body.toString("utf8"), "enclave");
});

test("mil main refuses a commercial domain and serves a loopback edge", async () => {
  const refused = await run("mil/main.mjs", milEnv({ CUMULUS_ROOT_DOMAIN: "cumuluscloud.app" }));
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /public SaaS/);
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-main-"));
  const child = spawn(process.execPath, ["mil/main.mjs"], {
    cwd: cloudRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...milEnv({ CUMULUS_MIL_ROLE: "edge", CUMULUS_MIL_SITE: "edge-1" }),
      CUMULUS_DATA_DIR: dir,
      CUMULUS_BIND: "127.0.0.1",
      CUMULUS_PORT: "0",
    },
  });
  let stdout = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mil main did not listen")), 8000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("cumulus-drive listening")) {
        clearTimeout(timer);
        resolve(JSON.parse(stdout.trim().split("\n").pop()));
      }
    });
    child.stderr.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`mil main exited ${code}: ${stdout}`));
    });
  });
  try {
    const line = await ready;
    assert.equal(line.edition, "mil");
    assert.equal(line.role, "edge");
    assert.equal(line.site, "edge-1");
    const health = await call(line.port, { path: "/healthz" });
    assert.equal(JSON.parse(health.body.toString("utf8")).region, "gov-east");
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});
