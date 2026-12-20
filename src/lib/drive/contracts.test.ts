import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DriveError } from "./errors.ts";
import { accountSecurityStatus } from "./account-security.ts";
import { syncDesign } from "./sync-design.ts";
import { PREVIEW_ALLOWED_HOSTS } from "../auth/preview.ts";

describe("DriveError", () => {
  it("carries status and code, and defaults the message to the code", () => {
    const e = new DriveError(404, "not_found");
    assert.ok(e instanceof Error);
    assert.equal(e.name, "DriveError");
    assert.equal(e.status, 404);
    assert.equal(e.code, "not_found");
    assert.equal(e.message, "not_found");
    assert.equal(new DriveError(400, "bad", "Bad input").message, "Bad input");
  });
});

describe("deferred contracts", () => {
  it("account security delegates 2FA and security keys to Cumulus://ID", () => {
    const s = accountSecurityStatus();
    assert.equal(s.twoFactor, "deferred");
    assert.equal(s.securityKeys, "deferred");
    assert.equal(s.authority, "id.cumuluscloud.app");
  });

  it("sync design stays deferred and lists every platform", () => {
    const s = syncDesign();
    assert.equal(s.status, "deferred");
    assert.deepEqual(s.platforms, ["desktop", "ios", "android", "offline"]);
  });

  it("preview hosts are a wildcard on the sandbox domain only", () => {
    assert.deepEqual([...PREVIEW_ALLOWED_HOSTS], ["*.grok-sandbox.com"]);
  });
});
