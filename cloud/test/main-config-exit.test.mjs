import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("main exits 1 with a clear message, not a stack trace, on a bad host config", () => {
  const secret = "x".repeat(32);
  const result = spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      CUMULUS_ROOT_DOMAIN: "not a host",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_ROOT_DOMAIN must be an exact hostname/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("main exits 1 on an unknown CUMULUS_STORAGE_DRIVER instead of silently using the filesystem", () => {
  const secret = "x".repeat(32);
  const result = spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      CUMULUS_STORAGE_DRIVER: "S3",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown CUMULUS_STORAGE_DRIVER S3/);
});

test("main exits 1 when the s3 storage driver is selected without its endpoint, bucket and keys", () => {
  const secret = "x".repeat(32);
  const result = spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      CUMULUS_STORAGE_DRIVER: "s3",
      CUMULUS_S3_ENDPOINT: "http://127.0.0.1:9000",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_S3_BUCKET, CUMULUS_S3_ACCESS_KEY, CUMULUS_S3_SECRET_KEY required/);
});

function runMain(extra) {
  const secret = "x".repeat(32);
  return spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      ...extra,
    },
  });
}

test("main exits 1 on an unknown CUMULUS_AUTH_MODE", () => {
  const result = runMain({ CUMULUS_AUTH_MODE: "oauth" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown CUMULUS_AUTH_MODE oauth/);
});

test("main exits 1 when CUMULUS_AUTH_MODE=supabase has no CUMULUS_SUPABASE_URL", () => {
  const result = runMain({ CUMULUS_AUTH_MODE: "supabase" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_SUPABASE_URL is required when CUMULUS_AUTH_MODE=supabase/);
});

test("main exits 1 with a clear message when CUMULUS_KMS_MASTER_KEY is the wrong size", () => {
  const result = runMain({ CUMULUS_KMS_MASTER_KEY: "x".repeat(32) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_KMS_MASTER_KEY must decode to 32 bytes/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("main exits 1 with a clear message, not a stack trace, when DATABASE_URL targets live Supabase", () => {
  const secret = "x".repeat(32);
  const result = spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      DATABASE_URL: "postgres://u:p@db.example.supabase.co:5432/postgres",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing live Supabase target/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("main exits 1 on a malformed CUMULUS_S3_ENDPOINT when the s3 driver is selected", () => {
  const secret = "x".repeat(32);
  const result = spawnSync(process.execPath, ["src/main.mjs"], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      CUMULUS_KMS_MASTER_KEY: "ab".repeat(32),
      CUMULUS_BOOTSTRAP_TOKEN: secret,
      CUMULUS_SHARE_SECRET: secret,
      CUMULUS_STORAGE_DRIVER: "s3",
      CUMULUS_S3_ENDPOINT: "seaweed:8333",
      CUMULUS_S3_BUCKET: "b",
      CUMULUS_S3_ACCESS_KEY: "a",
      CUMULUS_S3_SECRET_KEY: "s",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_S3_ENDPOINT/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("main exits 1 when CUMULUS_SUPABASE_URL is not an http(s) URL", () => {
  const result = runMain({ CUMULUS_AUTH_MODE: "supabase", CUMULUS_SUPABASE_URL: "not-a-url" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CUMULUS_SUPABASE_URL is not a URL/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

test("main exits 1 with a clear message when the database is unreachable at startup", () => {
  const result = runMain({ DATABASE_URL: "postgres://u:p@127.0.0.1:1/db" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cumulus-drive could not start: .*ECONNREFUSED/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});
