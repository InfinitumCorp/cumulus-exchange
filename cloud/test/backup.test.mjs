import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backupDrive, restoreDrive } from "../scripts/backup.mjs";
import { createServer } from "../src/server.mjs";
import { AUDIENCE, ISSUER, call, createTenant, fixture, listen, tokenFor } from "./helpers.mjs";

test("backup and restore keep versions, grants, stars and share settings, not only live objects", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 5_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "beta", cid: "cid_beta" })).status, 201);
  const all = ["drive.read", "drive.write", "drive.share"];
  const as = async (cid, purpose) => ({
    authorization: `Bearer ${await tokenFor(fx.keys.privateKey, cid, all)}`,
    "x-cumulus-purpose": purpose,
  });
  const put = async (port, text, keep) =>
    call(port, {
      method: "PUT",
      path: "/v1/objects/drive/a.txt",
      headers: { ...(await as("cid_alpha", "drive.write")), "content-type": "text/plain", ...(keep ? { "x-cumulus-keep-version": "1" } : {}) },
      body: Buffer.from(text),
    });
  const parity = async (port, body) =>
    call(port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...(await as("cid_alpha", "drive.write")), "content-type": "application/json" },
      body: JSON.stringify({ bucket: "drive", key: "a.txt", ...body }),
    });
  assert.equal((await put(fx.port, "one", false)).status, 200);
  assert.equal((await put(fx.port, "two", true)).status, 200);
  assert.equal((await parity(fx.port, { op: "star", starred: true })).status, 200);
  assert.equal((await parity(fx.port, { op: "invite", cid: "cid_beta", role: "viewer" })).status, 201);
  const share = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { ...(await as("cid_alpha", "drive.share")), "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "a.txt", ttlSeconds: 600, password: "open-sesame", maxDownloads: 3 }),
  });
  assert.equal(share.status, 201, share.body.toString("utf8"));

  const backupDir = path.join(fx.dir, "backup");
  const manifest = await backupDrive({ db: fx.app.drive.db, storage: fx.app.drive.storage, outDir: backupDir });
  // One live blob and one kept-version blob, plus tables.json.
  assert.equal(manifest.files.filter((file) => file.path.startsWith("blobs")).length, 2);

  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-restore-"));
  const restored = await createServer({
    sqlitePath: path.join(dir, "drive.sqlite"),
    blobsDir: path.join(dir, "blobs"),
    masterKey: fx.masterKey,
    bootstrapToken: fx.bootstrapToken,
    shareSecret: fx.shareSecret,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: fx.keys.jwks,
    limits: { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 5_000, defaultTenantObjects: 20 },
    now: () => new Date(fx.clock.ms),
  });
  await restoreDrive({ db: restored.drive.db, storage: restored.drive.storage, backupDir });
  const server = await listen(restored.handle);
  t.after(async () => {
    await server.close();
    await restored.close();
  });

  const read = async (cid) => call(server.port, { path: "/v1/objects/drive/a.txt", headers: await as(cid, "drive.read") });
  assert.equal((await read("cid_alpha")).body.toString("utf8"), "two");
  // The grant came back, so the grantee still reads the file.
  const granted = await read("cid_beta");
  assert.equal(granted.status, 200, granted.body.toString("utf8"));
  assert.equal(granted.body.toString("utf8"), "two");
  // The star came back.
  const starred = await call(server.port, { path: "/v1/objects/drive?view=starred", headers: await as("cid_alpha", "drive.read") });
  assert.deepEqual(JSON.parse(starred.body.toString("utf8")).objects.map((item) => item.object_key), ["a.txt"]);
  // The kept version and its ciphertext came back: restoring it serves the old bytes.
  const versions = await call(server.port, {
    path: "/v1/parity?op=versions&bucket=drive&key=a.txt",
    headers: await as("cid_alpha", "drive.read"),
  });
  const history = JSON.parse(versions.body.toString("utf8")).versions;
  assert.equal(history.length, 1);
  assert.equal((await parity(server.port, { op: "restore-version", versionId: history[0].id })).status, 200);
  assert.equal((await read("cid_alpha")).body.toString("utf8"), "one");
  // The share kept its password: without it the link is refused.
  const link = new URL(JSON.parse(share.body.toString("utf8")).url, "http://127.0.0.1");
  const noPassword = await call(server.port, { path: `/v1/shared${link.search}` });
  assert.notEqual(noPassword.status, 200);
  const withPassword = await call(server.port, {
    path: `/v1/shared${link.search}`,
    headers: { "x-share-password": "open-sesame" },
  });
  assert.equal(withPassword.status, 200, withPassword.body.toString("utf8"));
});
