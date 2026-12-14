import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backupDrive, restoreDrive } from "../scripts/backup.mjs";
import { openDatabase } from "../src/db.mjs";
import { createFilesystemDriver } from "../src/storage.mjs";
import { createTenant, fixture } from "./helpers.mjs";

// Backups run against a server that is still writing: a blob named by the table snapshot can be
// removed before the backup gets to copy it.

async function drive(t) {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 5_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const { db, storage } = fx.app.drive;
  const tenant = await db.getTenantByCid("cid_alpha");
  const put = (key, text) => fx.app.drive.putObject(tenant, "drive", key, Buffer.from(text), "text/plain");
  return { fx, db, storage, tenant, put, outDir: path.join(fx.dir, "backup") };
}

test("a backup taken while files are overwritten and deleted succeeds with the newer state", async (t) => {
  const { fx, db, storage, tenant, put, outDir } = await drive(t);
  await put("a.txt", "a-one");
  await put("b.txt", "b-one");

  // The writes land just before the first blob is read, after the snapshot was taken.
  let changed = false;
  const busy = {
    get: async (tenantId, blobId) => {
      if (!changed) {
        changed = true;
        await put("a.txt", "a-two");
        await fx.app.drive.deleteObject(tenant, "drive", "b.txt");
      }
      return storage.get(tenantId, blobId);
    },
  };
  const manifest = await backupDrive({ db, storage: busy, outDir });
  assert.equal(manifest.files.filter((file) => file.path.startsWith("blobs")).length, 1);

  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-restore-"));
  const restored = await openDatabase({ sqlitePath: path.join(dir, "drive.sqlite") });
  t.after(async () => {
    await restored.close();
    await rm(dir, { recursive: true, force: true });
  });
  const blobs = createFilesystemDriver(path.join(dir, "blobs"));
  await restoreDrive({ db: restored, storage: blobs, backupDir: outDir });
  const rows = await restored.query("select object_key, blob_id from objects");
  assert.deepEqual(rows.map((row) => row.object_key), ["a.txt"]);
  assert.equal(rows[0].blob_id, (await db.getObject(tenant.id, "drive", "a.txt")).blob_id);
});

test("a blob the database still names but storage lost fails the backup", async (t) => {
  const { db, storage, tenant, put, outDir } = await drive(t);
  await put("a.txt", "a-one");
  await storage.delete(tenant.id, (await db.getObject(tenant.id, "drive", "a.txt")).blob_id);
  await assert.rejects(backupDrive({ db, storage, outDir }), { code: "ENOENT" });
  await assert.rejects(access(path.join(outDir, "manifest.json")));
});

test("a backup gives up, without a manifest, on a file that changes at every attempt", async (t) => {
  const { db, storage, put, outDir } = await drive(t);
  await put("a.txt", "version-0");
  let writes = 0;
  const churn = {
    get: async (tenantId, blobId) => {
      await put("a.txt", `version-${++writes}`);
      return storage.get(tenantId, blobId);
    },
  };
  await assert.rejects(backupDrive({ db, storage: churn, outDir }), /kept changing/);
  assert.equal(writes, 10);
  await assert.rejects(access(path.join(outDir, "manifest.json")));
});
