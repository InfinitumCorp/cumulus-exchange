import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { atomicWrite } from "../src/atomic.mjs";

async function withTempDir(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "cumulus-atomic-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("atomicWrite writes a string and creates missing parent directories", async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, "nested", "deeper", "catalog.json");
    await atomicWrite(file, '{"ok":true}');
    assert.equal(await readFile(file, "utf8"), '{"ok":true}');
  });
});

test("atomicWrite accepts a Buffer and writes the exact bytes", async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, "ciphertext.bin");
    const bytes = Buffer.from([0, 1, 2, 254, 255]);
    await atomicWrite(file, bytes);
    assert.deepEqual(await readFile(file), bytes);
  });
});

test("atomicWrite replaces an existing file and leaves no temp files behind", async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, "state.txt");
    await atomicWrite(file, "first");
    await atomicWrite(file, "second, longer than the first");
    assert.equal(await readFile(file, "utf8"), "second, longer than the first");
    const entries = await readdir(root);
    assert.deepEqual(entries, ["state.txt"]);
  });
});

test("atomicWrite stores the file with mode 0600", async () => {
  if (process.platform === "win32") return;
  await withTempDir(async (root) => {
    const file = path.join(root, "private.key");
    await atomicWrite(file, "secret-bytes");
    const info = await stat(file);
    assert.equal(info.mode & 0o777, 0o600);
  });
});

test("atomicWrite refuses a target that is a directory and removes its temp file", async () => {
  await withTempDir(async (root) => {
    const target = path.join(root, "occupied");
    await mkdir(target);
    await assert.rejects(atomicWrite(target, "data"));
    // The directory is untouched and no temp file is left next to it.
    const entries = await readdir(root);
    assert.deepEqual(entries, ["occupied"]);
    assert.deepEqual(await readdir(target), []);
  });
});
