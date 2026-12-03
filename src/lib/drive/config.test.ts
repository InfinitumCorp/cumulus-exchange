import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DriveError } from "@/lib/drive/errors";
import { readDriveConfig } from "@/lib/drive/config";

const ENV_KEYS = [
  "VERCEL",
  "GROK_PROJECT_ID",
  "DATABASE_URL",
  "CUMULUS_BLOB_ROOT",
  "CUMULUS_PGLITE_DIR",
  "CUMULUS_DRIVE_QUOTA_BYTES",
  "CUMULUS_DRIVE_MAX_OBJECT_BYTES",
  "CUMULUS_DRIVE_STALE_MS",
] as const;

const saved: Record<string, string | undefined> = {};
let scratch: string;
let blobRoot: string;
let pgliteDir: string;

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  // tmpdir() sits outside the repository, which the config refuses to use.
  scratch = await mkdtemp(path.join(tmpdir(), "drive-config-test-"));
  blobRoot = path.join(scratch, "blobs");
  pgliteDir = path.join(scratch, "pglite");
  await mkdir(blobRoot);
  await mkdir(pgliteDir);
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(scratch, { recursive: true, force: true });
});

function useStorage(): void {
  process.env.CUMULUS_BLOB_ROOT = blobRoot;
  process.env.CUMULUS_PGLITE_DIR = pgliteDir;
}

async function assertRefused(message: RegExp | string, code = "storage_unconfigured"): Promise<void> {
  await assert.rejects(readDriveConfig(), (err: unknown) => {
    assert.ok(err instanceof DriveError, "expected a DriveError");
    assert.equal(err.status, 503);
    assert.equal(err.code, code);
    if (typeof message === "string") assert.ok(err.message.includes(message), err.message);
    else assert.match(err.message, message);
    return true;
  });
}

describe("readDriveConfig: hosted refusals", () => {
  it("refuses an ephemeral Vercel host even when storage is set", async () => {
    useStorage();
    process.env.VERCEL = "1";
    await assertRefused("ephemeral hosted disk");
  });

  it("refuses a Grok-hosted project even when storage is set", async () => {
    useStorage();
    process.env.GROK_PROJECT_ID = "project-1";
    await assertRefused("ephemeral hosted disk");
  });

  it("refuses a hosted DATABASE_URL", async () => {
    useStorage();
    process.env.DATABASE_URL = "postgres://example.invalid/db";
    await assertRefused("Unset DATABASE_URL");
  });

  it("treats a whitespace-only DATABASE_URL as unset", async () => {
    useStorage();
    process.env.DATABASE_URL = "   ";
    const config = await readDriveConfig();
    assert.equal(config.blobRoot, blobRoot);
  });
});

describe("readDriveConfig: storage paths", () => {
  it("refuses when either storage variable is missing", async () => {
    process.env.CUMULUS_BLOB_ROOT = blobRoot;
    await assertRefused("Set CUMULUS_BLOB_ROOT and CUMULUS_PGLITE_DIR");

    delete process.env.CUMULUS_BLOB_ROOT;
    process.env.CUMULUS_PGLITE_DIR = pgliteDir;
    await assertRefused("Set CUMULUS_BLOB_ROOT and CUMULUS_PGLITE_DIR");
  });

  it("refuses a relative path", async () => {
    process.env.CUMULUS_BLOB_ROOT = "relative/blobs";
    process.env.CUMULUS_PGLITE_DIR = pgliteDir;
    await assertRefused("CUMULUS_BLOB_ROOT must be an absolute path");
  });

  it("refuses a directory inside the repository", async () => {
    process.env.CUMULUS_BLOB_ROOT = path.join(process.cwd(), "drive-config-should-not-exist");
    process.env.CUMULUS_PGLITE_DIR = pgliteDir;
    await assertRefused("CUMULUS_BLOB_ROOT must sit outside the repository");
  });

  it("refuses a directory that does not exist yet", async () => {
    process.env.CUMULUS_BLOB_ROOT = blobRoot;
    process.env.CUMULUS_PGLITE_DIR = path.join(scratch, "missing");
    await assertRefused("CUMULUS_PGLITE_DIR does not exist yet");
  });

  it("refuses a storage root that is a symlink", async () => {
    const link = path.join(scratch, "blobs-link");
    await symlink(blobRoot, link);
    process.env.CUMULUS_BLOB_ROOT = link;
    process.env.CUMULUS_PGLITE_DIR = pgliteDir;
    await assertRefused("must be a real directory, not a symlink");
  });

  it("refuses a storage root that is a file", async () => {
    const file = path.join(scratch, "not-a-dir");
    await writeFile(file, "x");
    process.env.CUMULUS_BLOB_ROOT = file;
    process.env.CUMULUS_PGLITE_DIR = pgliteDir;
    await assertRefused("must be a real directory, not a symlink");
  });
});

describe("readDriveConfig: defaults and limits", () => {
  it("returns the resolved directories and the default limits", async () => {
    useStorage();
    const config = await readDriveConfig();
    assert.equal(config.blobRoot, path.resolve(blobRoot));
    assert.equal(config.pgliteDir, path.resolve(pgliteDir));
    assert.equal(config.quotaBytes, 100 * 1024 * 1024);
    assert.equal(config.maxObjectBytes, 25 * 1024 * 1024);
    assert.equal(config.staleMs, 15 * 60 * 1000);
  });

  it("reads explicit numeric overrides", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_QUOTA_BYTES = "5000";
    process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "700";
    process.env.CUMULUS_DRIVE_STALE_MS = "60000";
    const config = await readDriveConfig();
    assert.equal(config.quotaBytes, 5000);
    assert.equal(config.maxObjectBytes, 700);
    assert.equal(config.staleMs, 60000);
  });

  it("clamps the per-object cap to the quota", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_QUOTA_BYTES = "1000";
    process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "5000";
    const config = await readDriveConfig();
    assert.equal(config.maxObjectBytes, 1000);
  });

  it("refuses a non-integer override", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_QUOTA_BYTES = "1.5";
    await assertRefused("CUMULUS_DRIVE_QUOTA_BYTES must be a positive integer");
  });

  it("refuses a zero or negative override", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_STALE_MS = "0";
    await assertRefused("CUMULUS_DRIVE_STALE_MS is outside 1..86400000");
  });

  it("refuses a quota above the 2 GB cap", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_QUOTA_BYTES = "2000000001";
    await assertRefused("CUMULUS_DRIVE_QUOTA_BYTES is outside 1..2000000000");
  });

  it("refuses a stale window above one day", async () => {
    useStorage();
    process.env.CUMULUS_DRIVE_STALE_MS = "86400001";
    await assertRefused("CUMULUS_DRIVE_STALE_MS is outside 1..86400000");
  });
});
