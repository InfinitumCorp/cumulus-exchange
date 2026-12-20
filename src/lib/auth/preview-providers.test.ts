import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PREVIEW_ALLOWED_HOSTS } from "./preview.ts";
import {
  CUMULUS_ID_CREATE_PROVIDER_ID,
  CUMULUS_ID_PROVIDER_ID,
  SIGN_IN_PROVIDERS,
} from "./providers.ts";
import * as cumulusId from "./cumulus-id.ts";

describe("PREVIEW_ALLOWED_HOSTS", () => {
  it("only lists host patterns, never a scheme, path, port or bare wildcard", () => {
    assert.ok(PREVIEW_ALLOWED_HOSTS.length > 0);
    for (const host of PREVIEW_ALLOWED_HOSTS) {
      assert.match(host, /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/, host);
      assert.ok(!host.includes("**"), host);
    }
  });

  it("scopes the wildcard to the sandbox domain", () => {
    assert.deepEqual([...PREVIEW_ALLOWED_HOSTS], ["*.grok-sandbox.com"]);
  });
});

describe("sign-in providers", () => {
  it("re-exports the Cumulus ID source of truth", () => {
    assert.equal(SIGN_IN_PROVIDERS, cumulusId.SIGN_IN_PROVIDERS);
  });

  it("offers sign-in and create with distinct ids", () => {
    const ids = SIGN_IN_PROVIDERS.map((p) => p.providerId);
    assert.deepEqual(ids, [CUMULUS_ID_PROVIDER_ID, CUMULUS_ID_CREATE_PROVIDER_ID]);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(SIGN_IN_PROVIDERS.map((p) => p.create), [false, true]);
  });
});
