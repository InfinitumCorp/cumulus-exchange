import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFilesystemDriver, createS3Driver } from "../src/storage.mjs";

const BLOB = "0123456789abcdef0123456789abcdef";

async function withDriver(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "cumulus-storage-"));
  try {
    await fn(createFilesystemDriver(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("filesystem driver round-trips bytes and delete is idempotent", async () => {
  await withDriver(async (driver, root) => {
    await driver.put("tenant-1", BLOB, Buffer.from("hello"));
    assert.equal((await driver.get("tenant-1", BLOB)).toString(), "hello");
    await stat(path.join(root, "tenants", "tenant-1", BLOB));
    await driver.delete("tenant-1", BLOB);
    await driver.delete("tenant-1", BLOB);
    await assert.rejects(driver.get("tenant-1", BLOB), { code: "ENOENT" });
  });
});

test("filesystem driver rejects traversal and malformed tenant or blob ids", async () => {
  await withDriver(async (driver) => {
    for (const tenant of ["..", "a/b", "a\\b", "", "x".repeat(81), "../evil"]) {
      await assert.rejects(driver.put(tenant, BLOB, Buffer.from("x")), /Unsafe tenant id/, tenant);
    }
    for (const blob of ["../../etc/passwd", "ABCDEF0123456789ABCDEF0123456789", "abc", `${BLOB}0`]) {
      await assert.rejects(driver.get("tenant-1", blob), /Unsafe blob id/, blob);
      await assert.rejects(driver.delete("tenant-1", blob), /Unsafe blob id/, blob);
    }
  });
});

test("S3 driver refuses the live Supabase endpoint", () => {
  assert.throws(
    () => createS3Driver({ endpoint: "https://abc.supabase.co/storage/v1/s3", bucket: "b" }),
    /Refusing live Supabase target/,
  );
});
