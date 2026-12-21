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

function s3WithFakeClient(store = new Map()) {
  const driver = createS3Driver({
    endpoint: "http://127.0.0.1:9",
    bucket: "bkt",
    accessKeyId: "k",
    secretAccessKey: "s",
    loopbackOnly: true,
  });
  const calls = [];
  driver.client.send = async (command) => {
    const name = command.constructor.name;
    const input = command.input;
    calls.push({ name, input });
    if (name === "PutObjectCommand") store.set(input.Key, Buffer.from(input.Body));
    if (name === "DeleteObjectCommand") store.delete(input.Key);
    if (name === "GetObjectCommand") {
      if (!store.has(input.Key)) throw new Error("NoSuchKey");
      return { Body: { transformToByteArray: async () => new Uint8Array(store.get(input.Key)) } };
    }
    return {};
  };
  return { driver, calls, store };
}

test("S3 driver refuses non-loopback endpoints when loopbackOnly is set", () => {
  assert.throws(
    () => createS3Driver({ endpoint: "https://s3.example.com", bucket: "b", loopbackOnly: true }),
    Error,
  );
});

test("S3 driver validates ids before any request and uses tenants/<tenant>/<blob> keys", async () => {
  const { driver, calls, store } = s3WithFakeClient();
  await assert.rejects(driver.put("../x", BLOB, Buffer.from("x")), /Unsafe tenant id/);
  await assert.rejects(driver.get("t", "nope"), /Unsafe blob id/);
  await assert.rejects(driver.delete("t", "nope"), /Unsafe blob id/);
  assert.equal(calls.length, 0);
  await driver.put("t-1", BLOB, Buffer.from("hi"));
  assert.deepEqual([...store.keys()], [`tenants/t-1/${BLOB}`]);
  assert.equal((await driver.get("t-1", BLOB)).toString(), "hi");
  await driver.delete("t-1", BLOB);
  assert.equal(store.size, 0);
});

test("S3 probe creates a missing bucket and removes its blob even when the read-back fails", async () => {
  const { driver, calls, store } = s3WithFakeClient();
  const send = driver.client.send;
  driver.client.send = async (command) => {
    if (command.constructor.name === "HeadBucketCommand") throw new Error("NotFound");
    if (command.constructor.name === "GetObjectCommand") throw new Error("boom");
    return send(command);
  };
  await assert.rejects(driver.probe(), /boom/);
  assert.ok(calls.some((c) => c.name === "CreateBucketCommand"));
  assert.ok(calls.some((c) => c.name === "DeleteObjectCommand"));
  assert.equal(store.size, 0);
});
