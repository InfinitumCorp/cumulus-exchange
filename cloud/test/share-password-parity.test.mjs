import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../src/errors.mjs";
import { hashSharePassword, runParity, sharePasswordMatches } from "../src/parity.mjs";

// A drive stub whose database has no rows. Only the refusals that happen before any write are exercised.
function emptyDrive() {
  const calls = [];
  return {
    calls,
    db: {
      async getObject() {
        return null;
      },
      async query(sql, params) {
        calls.push({ sql, params });
        return [];
      },
    },
  };
}

const TENANT = { id: "tenant_a", cid: "cid_owner" };

test("share password hash is a six-part scrypt string and verifies only the same password", () => {
  const stored = hashSharePassword("share-secret");
  const parts = stored.split("$");
  assert.equal(parts.length, 6);
  assert.deepEqual(parts.slice(0, 4), ["scrypt", "16384", "8", "1"]);
  assert.equal(sharePasswordMatches("share-secret", stored), true);
  assert.equal(sharePasswordMatches("share-secreT", stored), false);
  assert.equal(sharePasswordMatches("", stored), false);
});

test("share password hash salts each call, so the same password hashes differently", () => {
  const a = hashSharePassword("same-password");
  const b = hashSharePassword("same-password");
  assert.notEqual(a, b);
  assert.equal(sharePasswordMatches("same-password", a), true);
  assert.equal(sharePasswordMatches("same-password", b), true);
});

test("share password must be a string of 4 to 128 characters", () => {
  for (const bad of ["abc", "", 1234, null, "x".repeat(129)]) {
    assert.throws(() => hashSharePassword(bad), (error) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "InvalidPassword");
      return true;
    });
  }
  assert.equal(typeof hashSharePassword("abcd"), "string");
  assert.equal(typeof hashSharePassword("x".repeat(128)), "string");
});

test("sharePasswordMatches refuses a stored value that is not the scrypt format", () => {
  assert.equal(sharePasswordMatches("share-secret", undefined), false);
  assert.equal(sharePasswordMatches("share-secret", 42), false);
  assert.equal(sharePasswordMatches(undefined, hashSharePassword("share-secret")), false);
  assert.equal(sharePasswordMatches("share-secret", "bcrypt$10$abc"), false);
  assert.equal(sharePasswordMatches("share-secret", "plain-text-password"), false);
});

test("runParity refuses an unknown operation with 404", async () => {
  await assert.rejects(runParity(emptyDrive(), TENANT, { op: "nope" }), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "NotFound");
    return true;
  });
});

test("runParity refuses trash on a missing object before writing anything", async () => {
  const drive = emptyDrive();
  await assert.rejects(runParity(drive, TENANT, { op: "trash", bucket: "b", key: "k" }), (error) => {
    assert.equal(error.status, 404);
    assert.equal(error.code, "NoSuchKey");
    return true;
  });
  assert.equal(drive.calls.length, 0);
});

test("runParity invite checks the role and the Cumulus://ID before it looks up the object", async () => {
  const drive = emptyDrive();
  const badRole = { op: "invite", bucket: "b", key: "k", role: "owner", cid: "cid_friend" };
  await assert.rejects(runParity(drive, TENANT, badRole), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, "InvalidRole");
    return true;
  });
  const badCid = { op: "invite", bucket: "b", key: "k", role: "viewer", cid: "not-a-cid" };
  await assert.rejects(runParity(drive, TENANT, badCid), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, "InvalidCid");
    return true;
  });
  assert.equal(drive.calls.length, 0);
});

test("runParity invite refuses to invite the owner of the tenant", async () => {
  const drive = emptyDrive();
  drive.db.getObject = async () => ({ size_bytes: 1 });
  const self = { op: "invite", bucket: "b", key: "k", role: "editor", cid: TENANT.cid };
  await assert.rejects(runParity(drive, TENANT, self), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, "InvalidCid");
    return true;
  });
  assert.equal(drive.calls.length, 0);
});

test("runParity security report keeps 2FA and security keys deferred to Cumulus://ID", async () => {
  const result = await runParity(emptyDrive(), TENANT, { op: "security" });
  assert.equal(result.status, 200);
  assert.equal(result.body.twoFactor, "deferred");
  assert.equal(result.body.securityKeys, "deferred");
  assert.equal(result.body.authority, "id.cumuluscloud.app");
});
