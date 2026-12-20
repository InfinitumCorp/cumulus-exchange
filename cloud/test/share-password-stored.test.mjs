import test from "node:test";
import assert from "node:assert/strict";
import { hashSharePassword, sharePasswordMatches } from "../src/parity.mjs";

test("a valid share password round-trips", () => {
  const stored = hashSharePassword("hunter22");
  assert.equal(sharePasswordMatches("hunter22", stored), true);
  assert.equal(sharePasswordMatches("wrong-pass", stored), false);
});

test("corrupt or tampered stored hashes return false instead of throwing", () => {
  const [, , , , salt, key] = hashSharePassword("hunter22").split("$");
  for (const stored of [
    `scrypt$abc$8$1$${salt}$${key}`,
    `scrypt$16385$8$1$${salt}$${key}`,
    `scrypt$1073741824$8$1$${salt}$${key}`,
    `scrypt$16384$8$1$$${key}`,
    "scrypt$16384$8$1$x",
    "",
  ]) {
    assert.equal(sharePasswordMatches("hunter22", stored), false, stored);
  }
});
