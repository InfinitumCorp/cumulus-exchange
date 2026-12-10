import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { readDriveConfig } from "./config.ts";
import { DriveError } from "./errors.ts";

const KEYS = [
  "VERCEL",
  "GROK_PROJECT_ID",
  "DATABASE_URL",
  "CUMULUS_BLOB_ROOT",
  "CUMULUS_PGLITE_DIR",
  "CUMULUS_DRIVE_QUOTA_BYTES",
  "CUMULUS_DRIVE_MAX_OBJECT_BYTES",
  "CUMULUS_DRIVE_STALE_MS",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const dir = await mkdtemp(path.join(tmpdir(), "cumulus-config-"));
const blob = path.join(dir, "blob");
const pg = path.join(dir, "pg");
await mkdir(blob);
await mkdir(pg);

after(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  process.env.CUMULUS_BLOB_ROOT = blob;
  process.env.CUMULUS_PGLITE_DIR = pg;
});

async function refuses(pattern: RegExp) {
  await assert.rejects(readDriveConfig(), (err: unknown) => {
    assert.ok(err instanceof DriveError);
    assert.equal(err.status, 503);
    assert.match(err.message, pattern);
    return true;
  });
}

test("valid directories give defaults", async () => {
  const cfg = await readDriveConfig();
  assert.equal(cfg.blobRoot, path.resolve(blob));
  assert.equal(cfg.pgliteDir, path.resolve(pg));
  assert.equal(cfg.quotaBytes, 100 * 1024 * 1024);
  assert.equal(cfg.maxObjectBytes, 25 * 1024 * 1024);
  assert.equal(cfg.staleMs, 15 * 60 * 1000);
});

test("max object size never exceeds the quota", async () => {
  process.env.CUMULUS_DRIVE_QUOTA_BYTES = "1000";
  process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "5000";
  const cfg = await readDriveConfig();
  assert.equal(cfg.quotaBytes, 1000);
  assert.equal(cfg.maxObjectBytes, 1000);
});

test("ephemeral hosts and a hosted DATABASE_URL are refused", async () => {
  process.env.VERCEL = "1";
  await refuses(/ephemeral/);
  delete process.env.VERCEL;
  process.env.GROK_PROJECT_ID = "p";
  await refuses(/ephemeral/);
  delete process.env.GROK_PROJECT_ID;
  process.env.DATABASE_URL = "postgres://x";
  await refuses(/DATABASE_URL/);
});

test("missing directories are refused", async () => {
  delete process.env.CUMULUS_PGLITE_DIR;
  await refuses(/Set CUMULUS_BLOB_ROOT/);
  process.env.CUMULUS_PGLITE_DIR = path.join(dir, "nope");
  await refuses(/does not exist/);
});

test("bad integers are refused", async () => {
  for (const bad of ["0", "-1", "1.5", "1e3", "abc", "99999999999999999999"]) {
    process.env.CUMULUS_DRIVE_QUOTA_BYTES = bad;
    await refuses(/CUMULUS_DRIVE_QUOTA_BYTES/);
  }
  delete process.env.CUMULUS_DRIVE_QUOTA_BYTES;
  process.env.CUMULUS_DRIVE_STALE_MS = String(86_400_001);
  await refuses(/outside/);
});

test("relative paths, files and paths inside the repository are refused", async () => {
  process.env.CUMULUS_BLOB_ROOT = "relative/blob";
  await refuses(/absolute/);
  const file = path.join(dir, "file");
  await writeFile(file, "x");
  process.env.CUMULUS_BLOB_ROOT = file;
  await refuses(/real directory/);
  process.env.CUMULUS_BLOB_ROOT = path.join(process.cwd(), "data");
  await refuses(/outside the repository/);
  process.env.CUMULUS_BLOB_ROOT = process.cwd();
  await refuses(/outside the repository/);
  if (process.platform !== "linux") {
    process.env.CUMULUS_BLOB_ROOT = path.join(process.cwd().toUpperCase(), "data");
    await refuses(/outside the repository/);
  }
});

test("a symlinked directory is refused", async (t) => {
  const link = path.join(dir, "link");
  try {
    await symlink(blob, link, "junction");
  } catch {
    t.skip("cannot create links here");
    return;
  }
  process.env.CUMULUS_BLOB_ROOT = link;
  await refuses(/symlink/);
});
