import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { watchPoolErrors } from "../src/db.mjs";

test("a dropped idle postgres connection is logged instead of crashing the server", () => {
  const pool = new EventEmitter();
  // Without a listener, emitting "error" throws (an unhandled 'error' event kills the process).
  assert.throws(() => pool.emit("error", new Error("boom")));
  const logged = [];
  watchPoolErrors(pool, (...args) => logged.push(args));
  assert.doesNotThrow(() => pool.emit("error", new Error("terminating connection due to administrator command")));
  assert.equal(logged.length, 1);
  assert.match(String(logged[0][1]), /terminating connection/);
});
