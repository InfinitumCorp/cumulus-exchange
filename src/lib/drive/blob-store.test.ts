import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { assertObjectKey, newObjectKey } from "./blob-store.ts";

const OBJECT_ID = "0b1f6a2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
const USER_HASH = (userId: string) => createHash("sha256").update(userId).digest("hex");

test("newObjectKey files the object under a hash of the user id, never the raw id", () => {
  const key = newObjectKey("cid_alex", OBJECT_ID);
  assert.equal(key, `drive/${USER_HASH("cid_alex")}/${OBJECT_ID}`);
  assert.ok(!key.includes("cid_alex"));
  assert.doesNotThrow(() => assertObjectKey(key));
});

test("the same user always gets the same folder, and different users get different folders", () => {
  const a1 = newObjectKey("cid_alex", OBJECT_ID).split("/")[1];
  const a2 = newObjectKey("cid_alex", "1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7a8b").split("/")[1];
  const b = newObjectKey("cid_harbor", OBJECT_ID).split("/")[1];
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
});

test("newObjectKey refuses an object id that is not a lowercase v4 UUID", () => {
  for (const bad of ["../../etc/passwd", "obj-1", "0B1F6A2E-3C4D-4E5F-8A9B-0C1D2E3F4A5B", "0b1f6a2e-3c4d-1e5f-8a9b-0c1d2e3f4a5b", "0b1f6a2e-3c4d-4e5f-7a9b-0c1d2e3f4a5b", ""]) {
    assert.throws(() => newObjectKey("cid_alex", bad), /object_key_rejected/, bad);
  }
});

test("assertObjectKey rejects traversal, wrong prefixes and malformed keys", () => {
  const good = `drive/${USER_HASH("cid_alex")}/${OBJECT_ID}`;
  const bad = [
    `drive/${USER_HASH("cid_alex")}/../${OBJECT_ID}`,
    `drive/../${OBJECT_ID}`,
    `files/${USER_HASH("cid_alex")}/${OBJECT_ID}`,
    `/drive/${USER_HASH("cid_alex")}/${OBJECT_ID}`,
    `drive/${USER_HASH("cid_alex").toUpperCase()}/${OBJECT_ID}`,
    `drive/${USER_HASH("cid_alex")}/${OBJECT_ID}/extra`,
    `drive/${USER_HASH("cid_alex")}/${OBJECT_ID}\n`,
    `drive/${USER_HASH("cid_alex").slice(0, 63)}/${OBJECT_ID}`,
    "",
  ];
  assert.doesNotThrow(() => assertObjectKey(good));
  for (const key of bad) {
    assert.throws(() => assertObjectKey(key), /object_key_rejected/, JSON.stringify(key));
  }
});
