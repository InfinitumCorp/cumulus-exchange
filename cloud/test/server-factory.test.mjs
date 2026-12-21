import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createServer, masterKeyFromEnv } from "../src/server.mjs";
import { SUPABASE_PROJECT } from "../src/limits.mjs";
import { HttpError, isHttpError } from "../src/errors.mjs";

test("masterKeyFromEnv requires and validates CUMULUS_KMS_MASTER_KEY", () => {
  const key = randomBytes(32);
  assert.deepEqual(masterKeyFromEnv({ CUMULUS_KMS_MASTER_KEY: key.toString("hex") }), key);
  assert.deepEqual(masterKeyFromEnv({ CUMULUS_KMS_MASTER_KEY: key.toString("base64") }), key);
  assert.throws(() => masterKeyFromEnv({}), /required/);
  assert.throws(() => masterKeyFromEnv({ CUMULUS_KMS_MASTER_KEY: "c2hvcnQ=" }), /32 bytes/);
});

test("createServer refuses the live Supabase S3 endpoint before building a driver", async () => {
  await assert.rejects(
    createServer({
      storageDriver: "s3",
      s3: { endpoint: `https://${SUPABASE_PROJECT.ref}.supabase.co/storage/v1/s3` },
      db: { close: async () => {} },
    }),
    /Refusing live Supabase/,
  );
});

test("createServer wires a handler and close() closes the injected database once", async () => {
  let closed = 0;
  const blobsDir = await mkdtemp(path.join(tmpdir(), "cumulus-server-"));
  const server = await createServer({
    db: { close: async () => void closed++ },
    blobsDir,
    masterKey: randomBytes(32),
    shareSecret: randomBytes(32),
    authMode: "cid",
  });
  assert.equal(typeof server.handle, "function");
  assert.ok(server.drive);
  assert.ok(server.metrics);
  await server.close();
  assert.equal(closed, 1);
});

test("HttpError carries status/code/headers and isHttpError discriminates", () => {
  const err = new HttpError(429, "RateLimited", "slow down", { "retry-after": "3" });
  assert.equal(err.name, "HttpError");
  assert.equal(err.status, 429);
  assert.equal(err.code, "RateLimited");
  assert.equal(err.message, "slow down");
  assert.deepEqual(err.headers, { "retry-after": "3" });
  assert.ok(isHttpError(err));
  assert.ok(!isHttpError(new Error("x")));
  assert.ok(!isHttpError({ status: 500 }));
});
