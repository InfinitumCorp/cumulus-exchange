import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { backupDrive } from "../scripts/backup.mjs";
import { openDatabase } from "../src/db.mjs";
import { createFilesystemDriver } from "../src/storage.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));

async function goodBackup() {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-wrong-db-"));
  const db = await openDatabase({ sqlitePath: path.join(dir, "drive.sqlite") });
  await db.insertTenant({ id: "tn_a", name: "alpha", cid: "cid_alpha", maxBytes: 100, maxObjects: 5, createdAt: "2026-12-14T00:00:00.000Z" });
  const storage = createFilesystemDriver(path.join(dir, "blobs"));
  const outDir = path.join(dir, "backup");
  await backupDrive({ db, storage, outDir });
  await db.close();
  const read = async () => [
    await readFile(path.join(outDir, "manifest.json"), "utf8"),
    await readFile(path.join(outDir, "tables.json"), "utf8"),
  ];
  return { dir, storage, outDir, read };
}

test("the backup command refuses a database file that does not exist", async () => {
  const { dir, outDir, read } = await goodBackup();
  const before = await read();
  const typo = path.join(dir, "drvie.sqlite");
  await assert.rejects(
    run(process.execPath, [script, "backup", "--sqlite", typo, "--blobs", path.join(dir, "blobs"), "--dir", outDir]),
    (error) => error.code === 1 && /No database file/.test(error.stderr),
  );
  await assert.rejects(stat(typo), { code: "ENOENT" });
  assert.deepEqual(await read(), before);
});

test("an empty database does not replace a backup that holds tenants", async () => {
  const { dir, storage, outDir, read } = await goodBackup();
  const before = await read();
  const empty = await openDatabase({ sqlitePath: path.join(dir, "empty.sqlite") });
  await assert.rejects(backupDrive({ db: empty, storage, outDir }), /has no tenants/);
  assert.deepEqual(await read(), before);
  // A new Drive can still be backed up, and backed up again, into its own directory.
  const fresh = path.join(dir, "fresh-backup");
  await backupDrive({ db: empty, storage, outDir: fresh });
  await backupDrive({ db: empty, storage, outDir: fresh });
  await empty.close();
});
