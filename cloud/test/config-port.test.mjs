import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePort } from "../src/config.mjs";

test("parsePort defaults when unset or blank and accepts valid ports", () => {
  assert.equal(parsePort(undefined), 8092);
  assert.equal(parsePort("  "), 8092);
  assert.equal(parsePort(" 8080 "), 8080);
  assert.equal(parsePort("0"), 0);
  assert.equal(parsePort("65535"), 65535);
});

test("parsePort rejects non-numeric, fractional, negative and out-of-range values", () => {
  for (const bad of ["abc", "80.5", "-1", "65536", "1e3", "0x50", "99999999"]) {
    assert.throws(() => parsePort(bad), /CUMULUS_PORT/, bad);
  }
});
