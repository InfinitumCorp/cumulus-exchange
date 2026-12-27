import { test } from "node:test";
import assert from "node:assert/strict";
import { log, safeFields } from "../src/log.mjs";

test("credential fields are dropped regardless of case or nesting", () => {
  const safe = safeFields({
    Authorization: "Bearer x",
    accessToken: "t",
    client_secret: "s",
    nested: { password: "p", ok: 1, list: [{ apiKey: "k", keep: true }] },
    err: "boom",
  });
  assert.deepEqual(safe, { nested: { ok: 1, list: [{ keep: true }] }, err: "boom" });
});

test("reserved line fields cannot be overridden and long strings are cut", () => {
  const safe = safeFields({ level: "info", msg: "x", ts: "y", service: "z", big: "a".repeat(600) });
  assert.deepEqual(Object.keys(safe), ["big"]);
  assert.equal(safe.big.length, 501);
});

test("circular and bigint fields do not make logging throw", () => {
  const loop = { name: "a" };
  loop.self = loop;
  const original = console.log;
  const lines = [];
  console.log = (line) => lines.push(line);
  try {
    log("info", "hello", { loop, n: 10n });
  } finally {
    console.log = original;
  }
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.msg, "hello");
  assert.equal(parsed.loop.self, "[Circular]");
  assert.equal(parsed.n, "10");
});
