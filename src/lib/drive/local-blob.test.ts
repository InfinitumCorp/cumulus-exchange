import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { newObjectKey } from "./blob-store.ts";
import { localBlobStore, prepareBlobRoot } from "./local-blob.ts";

const dir = await mkdtemp(path.join(tmpdir(), "cumulus-localblob-"));
after(() => rm(dir, { recursive: true, force: true }));

test("a large object round-trips byte for byte and leaves no temp file", async () => {
  const root = await prepareBlobRoot(dir);
  const store = localBlobStore(root);
  const key = newObjectKey("user-a", randomUUID());
  const bytes = new Uint8Array(3 * 1024 * 1024 + 17);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31) & 0xff;
  await store.put(key, bytes);
  assert.equal(await store.exists(key), true);
  const back = await store.get(key);
  assert.equal(back.length, bytes.length);
  assert.ok(Buffer.from(back).equals(Buffer.from(bytes)));
  assert.deepEqual(await readdir(path.join(root, ".tmp")), []);
});

test("a second put to the same key is a collision, not an overwrite", async () => {
  const store = localBlobStore(await prepareBlobRoot(dir));
  const key = newObjectKey("user-b", randomUUID());
  await store.put(key, new TextEncoder().encode("first"));
  await assert.rejects(store.put(key, new TextEncoder().encode("second")), { code: "object_collision" });
  assert.equal(new TextDecoder().decode(await store.get(key)), "first");
});

test("remove is idempotent and exists reports false afterwards", async () => {
  const store = localBlobStore(await prepareBlobRoot(dir));
  const key = newObjectKey("user-c", randomUUID());
  await store.put(key, new Uint8Array([1, 2, 3]));
  await store.remove(key);
  await store.remove(key);
  assert.equal(await store.exists(key), false);
});

test("keys outside the drive/<sha256>/<uuid> shape are refused", async () => {
  const store = localBlobStore(await prepareBlobRoot(dir));
  await assert.rejects(store.put("../escape", new Uint8Array([1])), /object_key_rejected/);
  await assert.rejects(store.get("drive/../../etc/passwd"), /object_key_rejected/);
});

test("a relative or in-repo blob root is refused", async () => {
  await assert.rejects(prepareBlobRoot("relative/dir"), { code: "storage_unconfigured" });
  await assert.rejects(prepareBlobRoot(path.join(process.cwd(), "blobs")), { code: "storage_unconfigured" });
});
