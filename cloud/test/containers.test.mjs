import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";
import { randomBytes } from "node:crypto";
import { createServer } from "../src/server.mjs";
import { call, createTenant, listen, testKeys, tokenFor, ISSUER, AUDIENCE } from "./helpers.mjs";
import { ensureContainers, POSTGRES_URL, S3_ENDPOINT } from "./containers.mjs";

const docker = spawnSync("docker", ["--version"], { stdio: "ignore" });

nodeTest("postgres quotas and seaweedfs S3 stub stay on loopback", { skip: docker.status === 0 ? false : "docker is not installed" }, async (t) => {
  await ensureContainers();
  const keys = await testKeys();
  const masterKey = randomBytes(32);
  const bootstrapToken = `boot_${randomBytes(12).toString("base64url")}`;
  const shareSecret = `share_${randomBytes(12).toString("base64url")}`;
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-pg-"));
  const suffix = randomBytes(3).toString("hex");

  const postgresApp = await createServer({
    databaseUrl: POSTGRES_URL,
    blobsDir: path.join(dir, "blobs"),
    masterKey,
    bootstrapToken,
    shareSecret,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: keys.jwks,
    limits: { projectBytes: 500, maxFileBytes: 100, defaultTenantBytes: 500, defaultTenantObjects: 10 },
  });
  const postgresHttp = await listen(postgresApp.handle);
  t.after(async () => {
    await postgresHttp.close();
    await postgresApp.close();
  });

  const created = await createTenant(postgresHttp.port, bootstrapToken, {
    name: `pg${suffix}`,
    cid: `cid_pg_${suffix}`,
    quota: { maxBytes: 40, maxObjects: 2 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const token = await tokenFor(keys.privateKey, `cid_pg_${suffix}`, ["drive.read", "drive.write"]);
  const put = await call(postgresHttp.port, {
    method: "PUT",
    path: "/v1/objects/docs/note.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write" },
    body: Buffer.from("postgres-bytes"),
  });
  assert.equal(put.status, 200, put.body.toString("utf8"));
  await postgresApp.close();
  await postgresHttp.close();

  const reopened = await createServer({
    databaseUrl: POSTGRES_URL,
    blobsDir: path.join(dir, "blobs"),
    masterKey,
    bootstrapToken,
    shareSecret,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: keys.jwks,
    limits: { projectBytes: 500, maxFileBytes: 100, defaultTenantBytes: 500, defaultTenantObjects: 10 },
  });
  const reopenedHttp = await listen(reopened.handle);
  t.after(async () => {
    await reopenedHttp.close();
    await reopened.close();
  });
  const got = await call(reopenedHttp.port, {
    path: "/v1/objects/docs/note.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(got.body.toString("utf8"), "postgres-bytes");
  const over = await call(reopenedHttp.port, {
    method: "PUT",
    path: "/v1/objects/docs/big.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write" },
    body: Buffer.alloc(30),
  });
  assert.equal(over.status, 403);

  const s3Dir = await mkdtemp(path.join(tmpdir(), "cumulus-s3-"));
  const s3App = await createServer({
    sqlitePath: path.join(s3Dir, "drive.sqlite"),
    storageDriver: "s3",
    s3: {
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      bucket: "cumulus-drive-test",
      accessKeyId: "cumulus-test",
      secretAccessKey: "cumulus-test-secret",
      loopbackOnly: true,
    },
    masterKey,
    bootstrapToken,
    shareSecret,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: keys.jwks,
    limits: { projectBytes: 1000, maxFileBytes: 100, defaultTenantBytes: 1000, defaultTenantObjects: 10 },
  });
  const s3Http = await listen(s3App.handle);
  t.after(async () => {
    await s3Http.close();
    await s3App.close();
  });
  const s3Tenant = await createTenant(s3Http.port, bootstrapToken, {
    name: `s3${suffix}`,
    cid: `cid_s3_${suffix}`,
  });
  assert.equal(s3Tenant.status, 201, JSON.stringify(s3Tenant.json));
  const s3Token = await tokenFor(keys.privateKey, `cid_s3_${suffix}`, ["drive.read", "drive.write"]);
  const uploaded = await call(s3Http.port, {
    method: "PUT",
    path: "/v1/objects/box/file.txt",
    headers: { authorization: `Bearer ${s3Token}`, "x-cumulus-purpose": "drive.write" },
    body: Buffer.from("s3-stub-bytes"),
  });
  assert.equal(uploaded.status, 200, uploaded.body.toString("utf8"));
  const downloaded = await call(s3Http.port, {
    path: "/v1/objects/box/file.txt",
    headers: { authorization: `Bearer ${s3Token}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.body.toString("utf8"), "s3-stub-bytes");
  const removed = await call(s3Http.port, {
    method: "DELETE",
    path: "/v1/objects/box/file.txt",
    headers: { authorization: `Bearer ${s3Token}`, "x-cumulus-purpose": "drive.write" },
  });
  assert.equal(removed.status, 204);
  const gone = await call(s3Http.port, {
    path: "/v1/objects/box/file.txt",
    headers: { authorization: `Bearer ${s3Token}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(gone.status, 404);
});

// Point CUMULUS_TEST_DATABASE_URL at any throwaway Postgres to run this without docker.
const externalPostgres = process.env.CUMULUS_TEST_DATABASE_URL;

nodeTest("two Drive processes on one postgres database keep quota and usage exact", { skip: externalPostgres || docker.status === 0 ? false : "docker is not installed" }, async (t) => {
  if (!externalPostgres) await ensureContainers();
  const keys = await testKeys();
  const bootstrapToken = `boot_${randomBytes(12).toString("base64url")}`;
  // An empty database, so that both instances also create the schema at the same moment.
  const tag = randomBytes(4).toString("hex");
  const { default: pg } = await import("pg");
  const admin = new pg.Pool({ connectionString: externalPostgres ?? POSTGRES_URL });
  await admin.query(`create database two_${tag}`);
  const database = new URL(externalPostgres ?? POSTGRES_URL);
  database.pathname = `/two_${tag}`;
  const apps = [];
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    for (const app of apps) await app.close();
    await admin.end();
  });
  const options = {
    databaseUrl: database.href,
    blobsDir: path.join(await mkdtemp(path.join(tmpdir(), "cumulus-pg2-")), "blobs"),
    masterKey: randomBytes(32),
    bootstrapToken,
    shareSecret: `share_${randomBytes(12).toString("base64url")}`,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: keys.jwks,
  };
  // Each instance has its own in-process lock, as two replicas of the server would.
  const started = await Promise.allSettled([createServer(options), createServer(options)]);
  for (const result of started) if (result.status === "fulfilled") apps.push(result.value);
  assert.deepEqual(started.map((result) => result.reason?.message), [undefined, undefined]);
  for (const app of apps) servers.push(await listen(app.handle));
  const ports = servers.map((server) => server.port);

  const cid = `cid_two_${tag}`;
  const created = await createTenant(ports[0], bootstrapToken, { name: `two${tag}`, cid, quota: { maxBytes: 500, maxObjects: 100 } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const token = await tokenFor(keys.privateKey, cid, ["drive.read", "drive.write"]);
  const headers = (purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const usage = async () => JSON.parse((await call(ports[0], { path: "/v1/usage", headers: headers("drive.read") })).body);
  const put = (i, key) => call(ports[i % 2], { method: "PUT", path: `/v1/objects/docs/${key}`, headers: headers("drive.write"), body: Buffer.alloc(100) });

  const uploads = await Promise.all(Array.from({ length: 20 }, (_, i) => put(i, `f${i}`)));
  const stored = uploads.flatMap((res, i) => (res.status === 200 ? [`f${i}`] : []));
  assert.deepEqual([...new Set(uploads.map((res) => res.status))].sort(), [200, 403]);
  assert.equal(stored.length, 5, "500 bytes of quota hold five 100-byte files");
  let now = await usage();
  assert.deepEqual([now.usedBytes, now.usedObjects], [500, 5]);

  const removed = await Promise.all(stored.map((key, i) => call(ports[i % 2], { method: "DELETE", path: `/v1/objects/docs/${key}`, headers: headers("drive.write") })));
  assert.deepEqual(removed.map((res) => res.status), [204, 204, 204, 204, 204]);
  now = await usage();
  assert.deepEqual([now.usedBytes, now.usedObjects], [0, 0]);

  const same = await Promise.all(Array.from({ length: 8 }, (_, i) => put(i, "same")));
  assert.deepEqual(same.map((res) => res.status), Array(8).fill(200));
  now = await usage();
  assert.deepEqual([now.usedBytes, now.usedObjects], [100, 1]);
});
