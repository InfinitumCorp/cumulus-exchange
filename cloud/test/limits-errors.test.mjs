import test from "node:test";
import assert from "node:assert/strict";
import { LIMITS, SUPABASE_PROJECT } from "../src/limits.mjs";
import { HttpError, isHttpError } from "../src/errors.mjs";

test("LIMITS keep per-file and tenant caps within the project budget", () => {
  assert.ok(LIMITS.maxFileBytes > 0);
  assert.ok(LIMITS.maxFileBytes <= LIMITS.defaultTenantBytes);
  assert.ok(LIMITS.defaultTenantBytes <= LIMITS.projectBytes);
  assert.ok(Number.isInteger(LIMITS.defaultTenantObjects) && LIMITS.defaultTenantObjects > 0);
  assert.equal(LIMITS.pausesWhenInactiveIfSwappedToSupabaseFreePlan, true);
});

test("SUPABASE_PROJECT describes the free plan target", () => {
  assert.equal(SUPABASE_PROJECT.plan, "free");
  assert.match(SUPABASE_PROJECT.ref, /^[a-z]{20}$/);
});

test("HttpError carries status, code, message and optional headers", () => {
  const e = new HttpError(429, "RateLimited", "slow down", { "retry-after": "5" });
  assert.ok(e instanceof Error);
  assert.equal(e.name, "HttpError");
  assert.equal(e.status, 429);
  assert.equal(e.code, "RateLimited");
  assert.equal(e.message, "slow down");
  assert.deepEqual(e.headers, { "retry-after": "5" });
  assert.equal(new HttpError(400, "X", "y").headers, undefined);
});

test("isHttpError only matches HttpError instances", () => {
  assert.equal(isHttpError(new HttpError(500, "E", "m")), true);
  assert.equal(isHttpError(new Error("m")), false);
  assert.equal(isHttpError({ status: 500, code: "E" }), false);
  assert.equal(isHttpError(null), false);
});
