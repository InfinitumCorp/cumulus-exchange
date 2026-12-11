import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backupDrive } from "../scripts/backup.mjs";
import { lastBackupSeconds } from "../src/drive.mjs";
import { createServer } from "../src/server.mjs";
import { AUDIENCE, ISSUER, call, createTenant, listen, testKeys, tokenFor } from "./helpers.mjs";

function gauge(text, name) {
  const line = text.split("\n").find((row) => row.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.slice(name.length + 1));
}

test("/metrics reports buckets and the backup manifest time, not a constant 0", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-metrics-"));
  const backupDir = path.join(dir, "backup");
  const keys = await testKeys();
  const bootstrapToken = `boot_${randomBytes(18).toString("base64url")}`;
  const app = await createServer({
    sqlitePath: path.join(dir, "drive.sqlite"),
    blobsDir: path.join(dir, "blobs"),
    masterKey: randomBytes(32),
    bootstrapToken,
    shareSecret: `share_${randomBytes(18).toString("base64url")}`,
    issuer: ISSUER,
    audience: AUDIENCE,
    authMode: "keycloak",
    jwks: keys.jwks,
    backupDir,
  });
  const server = await listen(app.handle);
  t.after(async () => {
    await server.close();
    await app.close();
  });

  const metrics = async () => (await call(server.port, { path: "/metrics" })).body.toString("utf8");
  assert.equal(gauge(await metrics(), "cumulus_last_backup_timestamp_seconds"), 0);

  for (const [name, cid] of [["alpha", "cid_alpha"], ["beta", "cid_beta"]]) {
    assert.equal((await createTenant(server.port, bootstrapToken, { name, cid })).status, 201);
  }
  const put = async (cid, bucket, key) =>
    call(server.port, {
      method: "PUT",
      path: `/v1/objects/${bucket}/${key}`,
      headers: {
        authorization: `Bearer ${await tokenFor(keys.privateKey, cid, ["drive.write"])}`,
        "x-cumulus-purpose": "drive.write",
        "content-type": "text/plain",
      },
      body: Buffer.from("x"),
    });
  // alpha: two files in "docs" plus one in "photos"; beta: one in "docs". Buckets are per tenant: 3.
  assert.equal((await put("cid_alpha", "docs", "a.txt")).status, 200);
  assert.equal((await put("cid_alpha", "docs", "b.txt")).status, 200);
  assert.equal((await put("cid_alpha", "photos", "c.txt")).status, 200);
  assert.equal((await put("cid_beta", "docs", "a.txt")).status, 200);

  const manifest = await backupDrive({ db: app.drive.db, storage: app.drive.storage, outDir: backupDir });
  const text = await metrics();
  assert.equal(gauge(text, "cumulus_buckets"), 3);
  assert.equal(gauge(text, "cumulus_objects"), 4);
  assert.equal(gauge(text, "cumulus_last_backup_timestamp_seconds"), Math.floor(Date.parse(manifest.createdAt) / 1000));
});

test("lastBackupSeconds is 0 without a directory, a manifest, or a valid time", async () => {
  assert.equal(await lastBackupSeconds(undefined), 0);
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-nobackup-"));
  assert.equal(await lastBackupSeconds(dir), 0);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify({ createdAt: "not a date" }));
  assert.equal(await lastBackupSeconds(dir), 0);
  await writeFile(path.join(dir, "manifest.json"), "{");
  assert.equal(await lastBackupSeconds(dir), 0);
});
