import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DriveError } from "./errors.ts";
import { accountSecurityStatus } from "./account-security.ts";
import { syncDesign } from "./sync-design.ts";

describe("DriveError", () => {
  it("carries status and code, and defaults the message to the code", () => {
    const e = new DriveError(404, "not_found");
    assert.ok(e instanceof Error);
    assert.equal(e.name, "DriveError");
    assert.equal(e.status, 404);
    assert.equal(e.code, "not_found");
    assert.equal(e.message, "not_found");
  });
  it("uses an explicit message when given", () => {
    assert.equal(new DriveError(400, "bad", "Nope").message, "Nope");
  });
});

describe("accountSecurityStatus", () => {
  it("delegates 2FA and security keys to Cumulus://ID without enrolling anything", () => {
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

describe("syncDesign", () => {
  it("is deferred and lists every client platform once", () => {
    const d = syncDesign();
    assert.equal(d.status, "deferred");
    assert.deepEqual([...d.platforms].sort(), ["android", "desktop", "ios", "offline"]);
    assert.match(d.reason, /sealed/);
  });
});
