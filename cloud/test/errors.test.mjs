import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, isHttpError } from "../src/errors.mjs";

test("HttpError carries status, code, message and headers", () => {
  const err = new HttpError(429, "RateLimited", "Slow down", { "Retry-After": "30" });
  assert.ok(err instanceof Error);
  assert.ok(err instanceof HttpError);
  assert.equal(err.name, "HttpError");
  assert.equal(err.status, 429);
  assert.equal(err.code, "RateLimited");
  assert.equal(err.message, "Slow down");
  assert.deepEqual(err.headers, { "Retry-After": "30" });
});

test("HttpError headers are undefined when none are given", () => {
  const err = new HttpError(404, "NotFound", "No such object");
  assert.equal(err.headers, undefined);
  assert.equal(err.status, 404);
});

test("isHttpError is true only for HttpError instances", () => {
  assert.equal(isHttpError(new HttpError(400, "BadRequest", "bad")), true);
  assert.equal(isHttpError(new Error("plain")), false);
  assert.equal(isHttpError(null), false);
  assert.equal(isHttpError(undefined), false);
  assert.equal(isHttpError("HttpError"), false);
  // A look-alike with the same shape but not built from the class is refused.
  const lookalike = Object.assign(new Error("fake"), { status: 500, code: "X", name: "HttpError" });
  assert.equal(isHttpError(lookalike), false);
});
