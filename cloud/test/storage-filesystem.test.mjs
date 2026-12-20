import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFilesystemDriver } from "../src/storage.mjs";

const BLOB = "a".repeat(32);

async function withDriver(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cumulus-fs-"));
  try {
    await fn(createFilesystemDriver(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("filesystem driver round-trips bytes under tenants/<tenant>/<blob>", async () => {
  await withDriver(async (driver, root) => {
    await driver.put("tenant-1", BLOB, Buffer.from("hello"));
    assert.equal((await driver.get("tenant-1", BLOB)).toString(), "hello");
    assert.ok((await stat(path.join(root, "tenants", "tenant-1", BLOB))).isFile());
  });
});

test("filesystem driver put overwrites and leaves no temp files", async () => {
  await withDriver(async (driver, root) => {
    await driver.put("t", BLOB, Buffer.from("one"));
    await driver.put("t", BLOB, Buffer.from("two"));
    assert.equal((await driver.get("t", BLOB)).toString(), "two");
    assert.deepEqual(await readdir(path.join(root, "tenants", "t")), [BLOB]);
  });
});

test("filesystem driver delete is idempotent and get of a missing blob rejects", async () => {
  await withDriver(async (driver) => {
    await driver.put("t", BLOB, Buffer.from("x"));
    await driver.delete("t", BLOB);
    await driver.delete("t", BLOB);
    await assert.rejects(driver.get("t", BLOB), { code: "ENOENT" });
  });
});

test("filesystem driver rejects unsafe tenant and blob ids before touching disk", async () => {
  await withDriver(async (driver, root) => {
    for (const tenant of ["..", "../x", "a/b", "a\\b", "", "x".repeat(81), "a b"]) {
      await assert.rejects(driver.put(tenant, BLOB, Buffer.from("x")), /Unsafe tenant id/, tenant);
      await assert.rejects(driver.get(tenant, BLOB), /Unsafe tenant id/, tenant);
      await assert.rejects(driver.delete(tenant, BLOB), /Unsafe tenant id/, tenant);
    }
    for (const blob of ["", "..", "A".repeat(32), "a".repeat(31), "a".repeat(33), `${"a".repeat(31)}/`]) {
      await assert.rejects(driver.put("t", blob, Buffer.from("x")), /Unsafe blob id/, blob);
    }
    await assert.rejects(stat(path.join(root, "tenants")), { code: "ENOENT" });
  });
});

test("filesystem driver isolates the same blob id across tenants", async () => {
  await withDriver(async (driver) => {
    await driver.put("a", BLOB, Buffer.from("A"));
    await driver.put("b", BLOB, Buffer.from("B"));
    await driver.delete("a", BLOB);
    assert.equal((await driver.get("b", BLOB)).toString(), "B");
  });
});
