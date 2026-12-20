import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { assertObjectKey, newObjectKey } from "./blob-store.ts";
import { accountSecurityStatus } from "./account-security.ts";
import { DriveError } from "./errors.ts";

const OBJECT_ID = "123e4567-e89b-42d3-a456-426614174000";

describe("object keys", () => {
  it("derives drive/<sha256(user)>/<object id>", () => {
    const key = newObjectKey("user-1", OBJECT_ID);
    assert.equal(key, `drive/${createHash("sha256").update("user-1").digest("hex")}/${OBJECT_ID}`);
  });

  it("keeps different users in different prefixes", () => {
    assert.notEqual(newObjectKey("a", OBJECT_ID), newObjectKey("b", OBJECT_ID));
  });

  it("rejects ids that are not v4 UUIDs, including traversal attempts", () => {
    for (const bad of ["../x", "", "a/b", "123e4567-e89b-12d3-a456-426614174000", `${OBJECT_ID}/..`]) {
      assert.throws(() => newObjectKey("u", bad), /object_key_rejected/);
    }
  });

  it("assertObjectKey rejects malformed keys", () => {
    const hash = "a".repeat(64);
    assert.doesNotThrow(() => assertObjectKey(`drive/${hash}/${OBJECT_ID}`));
    for (const bad of [`drive/${hash}/../${OBJECT_ID}`, `/drive/${hash}/${OBJECT_ID}`, `drive/${"A".repeat(64)}/${OBJECT_ID}`, `drive/short/${OBJECT_ID}`, `drive/${hash}/${OBJECT_ID}\n`]) {
      assert.throws(() => assertObjectKey(bad), /object_key_rejected/);
    }
  });
});

describe("DriveError", () => {
  it("carries status and code and defaults the message to the code", () => {
    const err = new DriveError(404, "not_found");
    assert.ok(err instanceof Error);
    assert.equal(err.name, "DriveError");
    assert.equal(err.status, 404);
    assert.equal(err.code, "not_found");
    assert.equal(err.message, "not_found");
    assert.equal(new DriveError(400, "bad", "details").message, "details");
  });
});

describe("accountSecurityStatus", () => {
  it("delegates 2FA and security keys to Cumulus ID", () => {
    const status = accountSecurityStatus();
    assert.equal(status.twoFactor, "deferred");
    assert.equal(status.securityKeys, "deferred");
    assert.equal(status.authority, "id.cumuluscloud.app");
  });
});
