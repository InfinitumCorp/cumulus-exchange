import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DriveError } from "./errors.ts";
import { accountSecurityStatus } from "./account-security.ts";

describe("DriveError", () => {
  it("carries status and code, and defaults the message to the code", () => {
    const err = new DriveError(404, "not_found");
    assert.ok(err instanceof Error);
    assert.equal(err.name, "DriveError");
    assert.equal(err.status, 404);
    assert.equal(err.code, "not_found");
    assert.equal(err.message, "not_found");
  });

  it("uses an explicit message when given", () => {
    assert.equal(new DriveError(413, "too_large", "File is too large").message, "File is too large");
  });
});

describe("accountSecurityStatus", () => {
  it("delegates 2FA and security keys to Cumulus://ID without calling it", () => {
    const status = accountSecurityStatus();
    assert.equal(status.twoFactor, "deferred");
    assert.equal(status.securityKeys, "deferred");
    assert.equal(status.authority, "id.cumuluscloud.app");
    assert.match(status.reason, /refuses id\.cumuluscloud\.app as a trusted session origin/);
  });
});
