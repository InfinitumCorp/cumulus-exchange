import assert from "node:assert/strict";
import { test } from "node:test";
import { createPgPool, isWorkersRuntime, pgPoolOptions } from "./pg-pool.ts";

const URL_ = "postgres://u:p@127.0.0.1:6543/postgres";

function withUserAgent<T>(userAgent: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

test("Node keeps the default long-lived pool", () => {
  assert.equal(isWorkersRuntime(), false);
  assert.deepEqual(pgPoolOptions(URL_), { connectionString: URL_ });
});

test("Cloudflare Workers use each connection once, so no socket outlives its request", () => {
  const options = withUserAgent("Cloudflare-Workers", () => pgPoolOptions(URL_));
  assert.equal(options.connectionString, URL_);
  assert.equal(options.maxUses, 1);
  assert.ok((options.idleTimeoutMillis ?? 0) <= 1);
});

test("an idle client's dropped connection is logged, not an unhandled error that kills the process", async () => {
  const pool = createPgPool(URL_);
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    // What node-postgres does when an idle pooled connection is terminated.
    assert.doesNotThrow(() => pool.emit("error", new Error("terminating connection due to administrator command"), {}));
  } finally {
    console.error = original;
    await pool.end();
  }
  assert.equal(logged.length, 1);
});
