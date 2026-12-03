import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFilesystemDriver } from "../src/storage.mjs";

const GOOD_BLOB = "0123456789abcdef0123456789abcdef";

async function withDriver(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "cumulus-blobs-"));
  try {
    return await fn(createFilesystemDriver(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

test("filesystem driver reports its kind and writes bytes under tenants/<tenant>/<blob>", async () => {
  await withDriver(async (driver, root) => {
    assert.equal(driver.kind, "filesystem");
    await driver.put("tenant_a", GOOD_BLOB, Buffer.from("hello"));
    const onDisk = path.join(root, "tenants", "tenant_a", GOOD_BLOB);
    assert.equal(await readFile(onDisk, "utf8"), "hello");
  });
});

test("filesystem driver round-trips bytes and delete removes them", async () => {
  await withDriver(async (driver) => {
    const bytes = Buffer.from([0, 1, 2, 254, 255]);
    await driver.put("tenant_a", GOOD_BLOB, bytes);
    assert.deepEqual(await driver.get("tenant_a", GOOD_BLOB), bytes);
    await driver.delete("tenant_a", GOOD_BLOB);
    await assert.rejects(driver.get("tenant_a", GOOD_BLOB));
  });
});

test("filesystem driver delete is quiet when the blob is already gone", async () => {
  await withDriver(async (driver) => {
    await driver.delete("tenant_a", GOOD_BLOB);
    await driver.delete("tenant_a", GOOD_BLOB);
  });
});

test("filesystem driver keeps one tenant's blobs apart from another's", async () => {
  await withDriver(async (driver) => {
    await driver.put("tenant_a", GOOD_BLOB, Buffer.from("a"));
    await driver.put("tenant_b", GOOD_BLOB, Buffer.from("b"));
    assert.equal((await driver.get("tenant_a", GOOD_BLOB)).toString(), "a");
    assert.equal((await driver.get("tenant_b", GOOD_BLOB)).toString(), "b");
    await driver.delete("tenant_a", GOOD_BLOB);
    assert.equal((await driver.get("tenant_b", GOOD_BLOB)).toString(), "b");
  });
});

test("filesystem driver refuses tenant ids that are not a single safe segment", async () => {
  await withDriver(async (driver, root) => {
    const bad = ["", "../escape", "a/b", "a\\b", "has space", "x".repeat(81), ".."];
    for (const tenant of bad) {
      await assert.rejects(driver.put(tenant, GOOD_BLOB, Buffer.from("x")), /Unsafe tenant id/, tenant);
    }
    assert.equal(await exists(path.join(root, "escape")), false);
  });
});

test("filesystem driver accepts a tenant id at the 80-character limit", async () => {
  await withDriver(async (driver) => {
    const tenant = "t".repeat(80);
    await driver.put(tenant, GOOD_BLOB, Buffer.from("ok"));
    assert.equal((await driver.get(tenant, GOOD_BLOB)).toString(), "ok");
  });
});

test("filesystem driver refuses blob ids that are not 32 lowercase hex digits", async () => {
  await withDriver(async (driver) => {
    const bad = [
      "",
      "0123456789abcdef0123456789abcde", // 31 characters
      "0123456789ABCDEF0123456789ABCDEF", // upper case
      "../../../../etc/passwd0000000000000",
      "0123456789abcdef0123456789abcdeg", // not hex
    ];
    for (const blob of bad) {
      await assert.rejects(driver.put("tenant_a", blob, Buffer.from("x")), /Unsafe blob id/, blob);
      await assert.rejects(driver.get("tenant_a", blob), /Unsafe blob id/, blob);
      await assert.rejects(driver.delete("tenant_a", blob), /Unsafe blob id/, blob);
    }
  });
});

test("filesystem driver probe round-trips a marker and leaves no probe blob behind", async () => {
  await withDriver(async (driver, root) => {
    assert.equal(await driver.probe(), true);
    const probeBlob = "aa".padEnd(32, "0");
    assert.equal(await exists(path.join(root, "tenants", "probe", probeBlob)), false);
  });
});
