import assert from "node:assert/strict";
import { test } from "node:test";
import { DriveError } from "./errors.ts";

test("DriveError is an Error named DriveError that carries status and code", () => {
  const err = new DriveError(403, "cross_site", "Blocked cross-site request");
  assert.ok(err instanceof Error);
  assert.ok(err instanceof DriveError);
  assert.equal(err.name, "DriveError");
  assert.equal(err.status, 403);
  assert.equal(err.code, "cross_site");
  assert.equal(err.message, "Blocked cross-site request");
});

test("without a message, DriveError uses the code as its message", () => {
  const err = new DriveError(413, "too_large");
  assert.equal(err.message, "too_large");
  assert.equal(err.code, "too_large");
  assert.equal(err.status, 413);
});

test("an empty-string message is kept, not replaced by the code", () => {
  // `??` only falls back for null and undefined, so "" is an explicit message.
  const err = new DriveError(400, "empty_body", "");
  assert.equal(err.message, "");
});
