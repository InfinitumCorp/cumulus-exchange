import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { log } from "../src/log.mjs";

/** Swap console.log and console.error for recorders; returns the captured lines. */
let stdout;
let stderr;
const realLog = console.log;
const realError = console.error;

beforeEach(() => {
  stdout = [];
  stderr = [];
  console.log = (line) => stdout.push(line);
  console.error = (line) => stderr.push(line);
});

afterEach(() => {
  console.log = realLog;
  console.error = realError;
});

/** Parse the single JSON line a log call wrote to stdout. */
function lastStdout() {
  assert.equal(stdout.length, 1, "expected exactly one stdout line");
  return JSON.parse(stdout[0]);
}

test("every redacted field name is dropped and the other fields survive", () => {
  const redacted = [
    "authorization",
    "apiKey",
    "api_key",
    "secret",
    "secretAccessKey",
    "masterKey",
    "token",
    "password",
    "wrappedDek",
    "wrappedKek",
    "wrappedSecret",
    "bootstrapToken",
  ];
  const fields = Object.fromEntries(redacted.map((key) => [key, "leak-me"]));
  fields.route = "/v1/drive";
  log("info", "request", fields);
  const out = lastStdout();
  for (const key of redacted) assert.equal(key in out, false, `${key} must not be logged`);
  assert.equal(out.route, "/v1/drive");
});

test("redaction is by exact field name, so similar names are kept", () => {
  log("info", "request", { tokenCount: 3, passwordHint: "x", secrets: "y", Token: "z" });
  const out = lastStdout();
  assert.equal(out.tokenCount, 3);
  assert.equal(out.passwordHint, "x");
  assert.equal(out.secrets, "y");
  assert.equal(out.Token, "z");
});

test("a line carries timestamp, level, message and the service name", () => {
  log("warn", "slow query", { ms: 812 });
  const out = lastStdout();
  assert.equal(out.level, "warn");
  assert.equal(out.msg, "slow query");
  assert.equal(out.service, "cumulus-cloud");
  assert.equal(out.ms, 812);
  assert.ok(!Number.isNaN(Date.parse(out.ts)), "ts must be an ISO timestamp");
});

test("info and warn go to stdout; error goes to stderr", () => {
  log("info", "a");
  log("warn", "b");
  log("error", "c");
  assert.equal(stdout.length, 2);
  assert.equal(stderr.length, 1);
  assert.equal(JSON.parse(stderr[0]).level, "error");
});

test("string fields longer than 500 characters are cut to 500 plus an ellipsis", () => {
  log("info", "big", { body: "a".repeat(600), short: "b".repeat(500) });
  const out = lastStdout();
  assert.equal(out.body, `${"a".repeat(500)}…`);
  assert.equal(out.short, "b".repeat(500), "exactly 500 characters is left whole");
});

test("non-string fields are passed through unchanged", () => {
  log("info", "numbers", { count: 42, ok: true, nested: { a: 1 } });
  const out = lastStdout();
  assert.equal(out.count, 42);
  assert.equal(out.ok, true);
  assert.deepEqual(out.nested, { a: 1 });
});

test("caller fields named ts, level, msg or service cannot overwrite the envelope", () => {
  log("error", "real message", { ts: "fake", level: "info", msg: "spoof", service: "other", route: "/x" });
  const out = JSON.parse(stderr[0]);
  assert.equal(out.msg, "real message");
  assert.equal(out.level, "error");
  assert.equal(out.service, "cumulus-cloud");
  assert.notEqual(out.ts, "fake");
  assert.ok(!Number.isNaN(Date.parse(out.ts)), "ts must stay an ISO timestamp");
  assert.equal(out.route, "/x", "other caller fields still survive");
});

test("a call with no fields still writes a valid line", () => {
  log("info", "bare");
  const out = lastStdout();
  assert.equal(out.msg, "bare");
  assert.equal(out.level, "info");
});
