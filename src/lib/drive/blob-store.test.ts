import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { assertObjectKey, newObjectKey } from "./blob-store.ts";

test("newObjectKey namespaces by sha256 of the user and keeps the object id", () => {
  const id = randomUUID();
  const key = newObjectKey("user-a", id);
  assert.equal(key, `drive/${createHash("sha256").update("user-a").digest("hex")}/${id}`);
  assert.notEqual(key, newObjectKey("user-b", id));
  assert.doesNotThrow(() => assertObjectKey(key));
});

test("newObjectKey rejects object ids that are not v4 UUIDs", () => {
  assert.throws(() => newObjectKey("u", "../../x"), /object_key_rejected/);
  assert.throws(() => newObjectKey("u", "not-a-uuid"), /object_key_rejected/);
  assert.throws(() => newObjectKey("u", "11111111-1111-1111-8111-111111111111"), /object_key_rejected/); // v1, not v4
});

test("assertObjectKey rejects traversal, extra segments, uppercase, and trailing newline", () => {
  const hash = "a".repeat(64);
  const id = randomUUID();
  assert.doesNotThrow(() => assertObjectKey(`drive/${hash}/${id}`));
  for (const bad of [
    "",
    `drive/${hash}/${id}/extra`,
    `/drive/${hash}/${id}`,
    `drive/${hash}/../${id}`,
    `drive/${hash.toUpperCase()}/${id}`,
    `drive/${hash.slice(1)}/${id}`,
    `other/${hash}/${id}`,
    `drive/${hash}/${id}\n`,
    `drive\\${hash}\\${id}`,
  ]) {
    assert.throws(() => assertObjectKey(bad), /object_key_rejected/, JSON.stringify(bad));
  }
});
