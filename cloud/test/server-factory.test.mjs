import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "../src/server.mjs";

test("createServer refuses a live Supabase S3 endpoint before any storage is built", async () => {
  let closed = false;
  const db = { async close() { closed = true; } };
  await assert.rejects(
    createServer({
      db,
      storageDriver: "s3",
      s3: { endpoint: "https://abc.supabase.co/storage/v1/s3", bucket: "b", accessKeyId: "a", secretAccessKey: "s" },
    }),
    /Refusing live Supabase/,
  );
  assert.equal(closed, false);
});

test("createServer close() closes the injected database exactly once per call", async () => {
  let closes = 0;
  const db = { async close() { closes += 1; } };
  const app = await createServer({
    db,
    storage: {},
    verifier: async () => null,
    masterKey: Buffer.alloc(32, 1),
    shareSecret: "x".repeat(32),
  });
  assert.equal(typeof app.handle, "function");
  await app.close();
  assert.equal(closes, 1);
});
