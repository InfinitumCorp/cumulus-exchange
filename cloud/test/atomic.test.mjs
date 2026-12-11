import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicWrite } from "../src/atomic.mjs";

test("atomicWrite replaces the file and leaves no temp file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-atomic-"));
  try {
    const file = path.join(dir, "blob");
    await atomicWrite(file, "one");
    await atomicWrite(file, Buffer.from("two"));
    assert.equal(await readFile(file, "utf8"), "two");
    assert.deepEqual(await readdir(dir), ["blob"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed write removes its temp file and keeps the old content", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-atomic-"));
  try {
    const file = path.join(dir, "blob");
    await atomicWrite(file, "kept");
    // A value writeFile refuses stands in for a write that fails part way (e.g. disk full).
    await assert.rejects(atomicWrite(file, 42));
    assert.deepEqual(await readdir(dir), ["blob"], "no stranded .tmp file");
    assert.equal(await readFile(file, "utf8"), "kept");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
