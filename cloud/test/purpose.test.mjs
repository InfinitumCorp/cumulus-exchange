import assert from "node:assert/strict";
import { test } from "node:test";
import { requirePurpose, safeEqual } from "../src/auth.mjs";

const user = (purposes) => ({ kind: "user", cid: "cid_a", purposes });

test("requirePurpose allows granted purpose + action", () => {
  requirePurpose(user(["drive.read"]), "drive.read", "object.get");
  requirePurpose(user(["drive.write"]), "drive.write", "object.put");
});

test("requirePurpose rejects non-user principals, missing and ungranted purposes", () => {
  assert.throws(() => requirePurpose(null, "drive.read", "object.get"), /Access denied/);
  assert.throws(() => requirePurpose({ kind: "bootstrap" }, "drive.read", "object.get"), /Access denied/);
  assert.throws(() => requirePurpose(user(["drive.read"]), "", "object.get"), /x-cumulus-purpose is required/);
  assert.throws(() => requirePurpose(user(["drive.read"]), "drive.write", "object.put"), /not granted/);
});

test("requirePurpose rejects actions outside the purpose and inherited keys", () => {
  assert.throws(() => requirePurpose(user(["drive.read"]), "drive.read", "object.put"), /does not allow/);
  assert.throws(() => requirePurpose(user(["drive.share"]), "drive.share", "object.delete"), /does not allow/);
  assert.throws(() => requirePurpose(user(["constructor"]), "constructor", "object.get"), /does not allow/);
  assert.throws(() => requirePurpose(user(["__proto__"]), "__proto__", "object.get"), /does not allow/);
});

test("safeEqual compares by value, including differing lengths", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});
