import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountSecurityStatus } from "./account-security.ts";

describe("accountSecurityStatus", () => {
  it("defers 2FA and security keys to Cumulus://ID without trusting it as a session origin", () => {
    const s = accountSecurityStatus();
    assert.equal(s.twoFactor, "deferred");
    assert.equal(s.securityKeys, "deferred");
    assert.equal(s.authority, "id.cumuluscloud.app");
    assert.match(s.reason, /refuses id\.cumuluscloud\.app as a trusted session origin/);
  });

  it("returns a fresh object each call so callers cannot mutate shared state", () => {
    const a = accountSecurityStatus();
    a.reason = "changed";
    assert.notEqual(accountSecurityStatus().reason, "changed");
  });
});
