import assert from "node:assert/strict";
import { test } from "node:test";
import { accountSecurityStatus } from "./account-security.ts";

test("two-factor and security keys stay deferred, pointing at the Cumulus://ID authority", () => {
  const status = accountSecurityStatus();
  assert.equal(status.twoFactor, "deferred");
  assert.equal(status.securityKeys, "deferred");
  assert.equal(status.authority, "id.cumuluscloud.app");
  assert.match(status.reason, /Cumulus:\/\/ID/);
  assert.match(status.reason, /id\.cumuluscloud\.app/);
});

test("the status exposes exactly the four documented fields", () => {
  assert.deepEqual(Object.keys(accountSecurityStatus()).sort(), ["authority", "reason", "securityKeys", "twoFactor"]);
});

test("each call returns a fresh object, so callers cannot mutate shared state", () => {
  const first = accountSecurityStatus();
  (first as { twoFactor: string }).twoFactor = "enabled";
  assert.equal(accountSecurityStatus().twoFactor, "deferred");
  assert.notEqual(first, accountSecurityStatus());
});
