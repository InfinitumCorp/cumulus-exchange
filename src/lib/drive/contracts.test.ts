import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DriveError } from "./errors.ts";
import { accountSecurityStatus } from "./account-security.ts";
import { syncDesign } from "./sync-design.ts";

describe("DriveError", () => {
  it("carries status and code, and defaults the message to the code", () => {
    const err = new DriveError(404, "not_found");
    assert.ok(err instanceof Error);
    assert.equal(err.name, "DriveError");
    assert.equal(err.status, 404);
    assert.equal(err.code, "not_found");
    assert.equal(err.message, "not_found");
  });

  it("keeps an explicit message separate from the code", () => {
    const err = new DriveError(400, "bad_bytes", "bytes are not base64");
    assert.equal(err.code, "bad_bytes");
    assert.equal(err.message, "bytes are not base64");
  });
});

describe("deferred-feature contracts", () => {
  it("delegates 2FA and security keys to Cumulus://ID without calling it", () => {
    const s = accountSecurityStatus();
    assert.equal(s.twoFactor, "deferred");
    assert.equal(s.securityKeys, "deferred");
    assert.equal(s.authority, "id.cumuluscloud.app");
    assert.match(s.reason, /Cumulus:\/\/ID/);
  });

  it("reports sync as deferred for every client platform", () => {
    const s = syncDesign();
    assert.equal(s.status, "deferred");
    assert.deepEqual(s.platforms, ["desktop", "ios", "android", "offline"]);
    assert.ok(s.reason.length > 0);
  });
});
