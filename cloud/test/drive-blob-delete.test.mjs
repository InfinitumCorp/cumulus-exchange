import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { createDrive } from "../src/drive.mjs";

// A fake metadata db that answers the three queries deleteObject makes.
function fakeDb() {
  const q = async (sql) => {
    if (sql.startsWith("select * from objects")) return [{ blob_id: "blob_one", size_bytes: 5 }];
    if (sql.startsWith("select * from tenants")) return [{ used_bytes: 5, used_objects: 1 }];
    return [];
  };
  return {
    kind: "fake",
    query: async () => [],
    transaction: async (fn) => fn(q),
  };
}

function fakeStorage(deleteImpl) {
  const calls = [];
  return {
    kind: "fake",
    calls,
    async put() {},
    async get() {
      return Buffer.alloc(0);
    },
    async delete(tenantId, blobId) {
      calls.push([tenantId, blobId]);
      return deleteImpl(tenantId, blobId);
    },
  };
}

function captureErrors(t) {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  t.after(() => {
    console.error = original;
  });
  return lines;
}

const tenant = { id: "tn_alpha" };

test("a successful blob delete logs nothing and removes the bytes", async (t) => {
  const lines = captureErrors(t);
  const storage = fakeStorage(async () => undefined);
  const drive = createDrive({ masterKey: randomBytes(32), db: fakeDb(), storage });

  await drive.deleteObject(tenant, "photos", "notes/hello.txt");

  assert.deepEqual(storage.calls, [["tn_alpha", "blob_one"]]);
  assert.deepEqual(lines, []);
});

test("a refused blob delete does not change the API result, but is logged with no secrets", async (t) => {
  const lines = captureErrors(t);
  const storage = fakeStorage(async () => {
    throw new Error("S3 DeleteObject refused (403)");
  });
  const drive = createDrive({ masterKey: randomBytes(32), db: fakeDb(), storage });

  await assert.doesNotReject(drive.deleteObject(tenant, "photos", "notes/hello.txt"));

  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, "error");
  assert.equal(entry.msg, "blob delete failed; bytes may be orphaned");
  assert.equal(entry.reason, "object deleted");
  assert.equal(entry.tenant, "tn_alpha");
  assert.equal(entry.blob, "blob_one");
  assert.equal(entry.err, "S3 DeleteObject refused (403)");
  assert.equal(lines[0].includes("notes/hello.txt"), false, "object key must not be logged");
});

test("a missing object still rejects with 404 and never touches storage", async (t) => {
  captureErrors(t);
  const emptyDb = {
    kind: "fake",
    query: async () => [],
    transaction: async (fn) => fn(async () => []),
  };
  const storage = fakeStorage(async () => undefined);
  const drive = createDrive({ masterKey: randomBytes(32), db: emptyDb, storage });

  await assert.rejects(drive.deleteObject(tenant, "photos", "missing.txt"), (error) => {
    assert.equal(error.status, 404);
    return true;
  });
  assert.deepEqual(storage.calls, []);
});

test("deleting an object also removes its version rows, version bytes and quota", async (t) => {
  captureErrors(t);
  // Current object is 5 bytes; two kept versions are 7 and 3 bytes. The tenant is using 15 bytes.
  const state = {
    usedBytes: 15,
    versions: [
      { id: "ver_a", blob_id: "blob_v1", size_bytes: 7 },
      { id: "ver_b", blob_id: "blob_v2", size_bytes: 3 },
    ],
    deletedVersions: false,
  };
  const q = async (sql, params = []) => {
    if (sql.startsWith("select * from objects")) return [{ blob_id: "blob_one", size_bytes: 5 }];
    if (sql.startsWith("select * from tenants")) return [{ used_bytes: state.usedBytes, used_objects: 1 }];
    if (sql.startsWith("select id, blob_id, size_bytes from versions")) return state.versions.map((v) => ({ ...v }));
    if (sql.startsWith("delete from versions")) {
      state.deletedVersions = true;
      state.versions = [];
      return [];
    }
    if (sql.startsWith("update tenants")) {
      state.usedBytes = params[1];
      return [];
    }
    return [];
  };
  const db = { kind: "fake", query: async () => [], transaction: async (fn) => fn(q) };
  const storage = fakeStorage(async () => undefined);
  const drive = createDrive({ masterKey: randomBytes(32), db, storage });

  await drive.deleteObject(tenant, "photos", "notes/hello.txt");

  assert.equal(state.deletedVersions, true);
  assert.deepEqual(state.versions, []);
  assert.equal(state.usedBytes, 0, "quota falls by the object and every version");
  assert.deepEqual(storage.calls.map(([, blob]) => blob).sort(), ["blob_one", "blob_v1", "blob_v2"]);
});
