import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountSecurityStatus } from "./account-security.ts";
import { DriveError } from "./errors.ts";

describe("accountSecurityStatus", () => {
  it("delegates 2FA and security keys to Cumulus://ID", () => {
    const s = accountSecurityStatus();
    assert.equal(s.twoFactor, "deferred");
    assert.equal(s.securityKeys, "deferred");
    assert.equal(s.authority, "id.cumuluscloud.app");
    assert.match(s.reason, /Cumulus:\/\/ID/);
  });

  it("returns a fresh object each call", () => {
    assert.notEqual(accountSecurityStatus(), accountSecurityStatus());
  });
});

describe("DriveError", () => {
  it("carries status and code, defaulting message to code", () => {
    const e = new DriveError(404, "not_found");
    assert.ok(e instanceof Error);
    assert.equal(e.name, "DriveError");
    assert.equal(e.status, 404);
    assert.equal(e.code, "not_found");
    assert.equal(e.message, "not_found");
  });

  it("uses an explicit message when given", () => {
    assert.equal(new DriveError(400, "bad", "Bad input").message, "Bad input");
  });
});
