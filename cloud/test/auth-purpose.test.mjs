import assert from "node:assert/strict";
import { test } from "node:test";
import { requirePurpose, safeEqual } from "../src/auth.mjs";
import { isHttpError } from "../src/errors.mjs";

const user = (purposes) => ({ kind: "user", cid: "cid_test", purposes, sub: "" });

function refusal(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

test("safeEqual matches equal strings and refuses anything else", () => {
  assert.equal(safeEqual("abc123", "abc123"), true);
  assert.equal(safeEqual("abc123", "abc124"), false);
  // Different lengths are refused without throwing.
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", "x"), false);
  // Non-strings are compared as their string form.
  assert.equal(safeEqual(42, "42"), true);
});

test("requirePurpose refuses anything that is not a user principal", () => {
  const err = refusal(() => requirePurpose({ kind: "bootstrap" }, "drive.read", "object.get"));
  assert.ok(isHttpError(err));
  assert.equal(err.status, 403);
  assert.equal(err.code, "AccessDenied");
  assert.ok(isHttpError(refusal(() => requirePurpose(null, "drive.read", "object.get"))));
});

test("requirePurpose asks for a purpose header", () => {
  const err = refusal(() => requirePurpose(user(["drive.read"]), undefined, "object.get"));
  assert.equal(err.status, 403);
  assert.equal(err.code, "PurposeRequired");
});

test("requirePurpose refuses a purpose the CID was not granted", () => {
  const err = refusal(() => requirePurpose(user(["drive.read"]), "drive.share", "share.create"));
  assert.equal(err.status, 403);
  assert.equal(err.code, "AccessDenied");
  assert.equal(err.message, "Purpose is not granted on this CID");
});

test("drive.read allows reads only", () => {
  const reader = user(["drive.read", "drive.write", "drive.share"]);
  for (const action of ["object.get", "object.list", "usage.get", "parity.read"]) {
    assert.equal(refusal(() => requirePurpose(reader, "drive.read", action)), null, action);
  }
  for (const action of ["object.put", "object.delete", "share.create", "parity.write"]) {
    const err = refusal(() => requirePurpose(reader, "drive.read", action));
    assert.equal(err?.code, "AccessDenied", action);
    assert.equal(err.message, "Purpose does not allow this action");
  }
});

test("drive.write allows object writes and parity writes, but not sharing", () => {
  const writer = user(["drive.write"]);
  for (const action of ["object.put", "object.delete", "parity.write", "object.get"]) {
    assert.equal(refusal(() => requirePurpose(writer, "drive.write", action)), null, action);
  }
  assert.equal(refusal(() => requirePurpose(writer, "drive.write", "share.create"))?.status, 403);
  assert.equal(refusal(() => requirePurpose(writer, "drive.write", "share.revoke"))?.status, 403);
});

test("drive.share allows sharing and read-only parity, but not object writes", () => {
  const sharer = user(["drive.share"]);
  for (const action of ["share.create", "share.revoke", "object.get", "object.list", "parity.read"]) {
    assert.equal(refusal(() => requirePurpose(sharer, "drive.share", action)), null, action);
  }
  for (const action of ["object.put", "object.delete", "parity.write", "usage.get"]) {
    assert.equal(refusal(() => requirePurpose(sharer, "drive.share", action))?.status, 403, action);
  }
});

test("an unknown action is refused even under a granted purpose", () => {
  const err = refusal(() => requirePurpose(user(["drive.write"]), "drive.write", "account.delete"));
  assert.equal(err?.code, "AccessDenied");
  assert.equal(err.message, "Purpose does not allow this action");
});
