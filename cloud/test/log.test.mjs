import assert from "node:assert/strict";
import { test } from "node:test";
import { log } from "../src/log.mjs";

function capture(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(line);
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return JSON.parse(lines[0]);
}

test("sensitive fields are dropped whatever their case or separator", () => {
  const out = capture(() =>
    log("info", "req", {
      Authorization: "Bearer x",
      access_token: "a",
      clientSecret: "b",
      "api-key": "c",
      password: "d",
      cookie: "e",
      path: "/files",
    }),
  );
  assert.equal(out.path, "/files");
  for (const key of ["Authorization", "access_token", "clientSecret", "api-key", "password", "cookie"]) {
    assert.equal(key in out, false, key);
  }
});

test("nested objects are scrubbed and long strings truncated", () => {
  const out = capture(() => log("info", "req", { headers: { authorization: "x", accept: "*/*" }, big: "a".repeat(600) }));
  assert.deepEqual(out.headers, { accept: "*/*" });
  assert.equal(out.big.length, 501);
});

test("names that merely contain token but do not end in it are kept", () => {
  const out = capture(() => log("info", "req", { tokenCount: 3, status: 200 }));
  assert.equal(out.tokenCount, 3);
  assert.equal(out.status, 200);
});

test("caller fields cannot overwrite the reserved log keys", () => {
  const out = capture(() => log("info", "real", { level: "debug", msg: "spoof", service: "x", ts: "t", extra: 1 }));
  assert.equal(out.level, "info");
  assert.equal(out.msg, "real");
  assert.equal(out.service, "cumulus-cloud");
  assert.notEqual(out.ts, "t");
  assert.equal(out.extra, 1);
});

test("null-prototype objects are scrubbed like plain objects", () => {
  const headers = Object.assign(Object.create(null), { authorization: "x", accept: "*/*" });
  const out = capture(() => log("info", "req", { headers }));
  assert.deepEqual(out.headers, { accept: "*/*" });
});

test("unserializable fields do not throw out of the logger", () => {
  const circular = {};
  circular.self = circular;
  const deep = { a: { b: { c: { d: circular } } } };
  for (const fields of [{ n: 10n }, deep, { toJSON() { throw new Error("x"); } }]) {
    const out = capture(() => log("info", "req", fields));
    assert.equal(out.msg, "req");
    assert.equal(out.fieldsDropped, true);
  }
});
