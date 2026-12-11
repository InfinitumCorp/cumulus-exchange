import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFilesystemDriver } from "../src/storage.mjs";

test("concurrent readiness probes on the filesystem driver all pass and leave nothing behind", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cumulus-probe-"));
  try {
    const driver = createFilesystemDriver(root);
    // /readyz can be hit by several checkers at once; one shared probe blob made them race.
    const results = await Promise.all(Array.from({ length: 8 }, () => driver.probe()));
    assert.deepEqual(results, Array(8).fill(true));
    assert.deepEqual(await readdir(path.join(root, "tenants", "probe")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a probe whose read fails still deletes its blob", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cumulus-probe-"));
  try {
    const driver = createFilesystemDriver(root);
    driver.get = async () => {
      throw new Error("read failed");
    };
    await assert.rejects(driver.probe(), /read failed/);
    assert.deepEqual(await readdir(path.join(root, "tenants", "probe")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
