import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, isHttpError } from "../src/errors.mjs";
import { LIMITS } from "../src/limits.mjs";

test("HttpError carries status, code, message and headers", () => {
  const err = new HttpError(429, "rate_limited", "slow down", { "retry-after": "5" });
  assert.ok(err instanceof Error);
  assert.equal(err.name, "HttpError");
  assert.equal(err.status, 429);
  assert.equal(err.code, "rate_limited");
  assert.equal(err.message, "slow down");
  assert.deepEqual(err.headers, { "retry-after": "5" });
});

test("HttpError headers are optional", () => {
  assert.equal(new HttpError(404, "not_found", "nope").headers, undefined);
});

test("isHttpError only matches HttpError instances", () => {
  assert.equal(isHttpError(new HttpError(400, "bad", "x")), true);
  assert.equal(isHttpError(new Error("x")), false);
  assert.equal(isHttpError({ status: 400, code: "bad" }), false);
  assert.equal(isHttpError(null), false);
});

test("LIMITS are positive integers and mutually consistent", () => {
  for (const key of ["projectBytes", "maxFileBytes", "defaultTenantBytes", "defaultTenantObjects"]) {
    assert.ok(Number.isSafeInteger(LIMITS[key]) && LIMITS[key] > 0, key);
  }
  assert.ok(LIMITS.maxFileBytes <= LIMITS.defaultTenantBytes);
  assert.ok(LIMITS.defaultTenantBytes <= LIMITS.projectBytes);
});
