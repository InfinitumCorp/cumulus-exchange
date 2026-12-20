import test from "node:test";
import assert from "node:assert/strict";
import { parseJwksJson } from "../src/config.mjs";

test("parseJwksJson returns undefined when unset or blank", () => {
  assert.equal(parseJwksJson(undefined), undefined);
  assert.equal(parseJwksJson("  "), undefined);
});

test("parseJwksJson accepts a JWK set", () => {
  assert.deepEqual(parseJwksJson(' {"keys":[]} '), { keys: [] });
});

test("parseJwksJson rejects malformed or non-JWKS input with a clear error", () => {
  for (const bad of ["{nope", "null", "[]", '"x"', '{"keys":"no"}', "{}"]) {
    assert.throws(() => parseJwksJson(bad), /CUMULUS_KEYCLOAK_JWKS_JSON/, bad);
  }
});
