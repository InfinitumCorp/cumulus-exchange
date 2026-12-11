import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installShutdown } from "../src/shutdown.mjs";

function fakeProcess() {
  const proc = new EventEmitter();
  proc.exits = [];
  proc.exit = (code) => proc.exits.push(code);
  return proc;
}

test("SIGTERM closes the server, then the app, then exits 0; a second signal does nothing more", async () => {
  const proc = fakeProcess();
  const order = [];
  const server = {
    close(cb) {
      order.push("server");
      setImmediate(cb);
    },
    closeIdleConnections() {
      order.push("idle");
    },
  };
  const stop = installShutdown(server, async () => order.push("app"), { proc });
  proc.emit("SIGTERM");
  proc.emit("SIGINT");
  await stop("SIGTERM");
  assert.deepEqual(order, ["server", "idle", "app"]);
  assert.deepEqual(proc.exits, [0]);
});

test("a failing close exits 1", async () => {
  const proc = fakeProcess();
  const stop = installShutdown({ close: (cb) => cb() }, async () => {
    throw new Error("db");
  }, { proc });
  await stop("SIGINT");
  assert.deepEqual(proc.exits, [1]);
});

test("a stuck close is cut off by the timeout with exit 1", async () => {
  const proc = fakeProcess();
  const stop = installShutdown({ close() {} }, async () => {}, { proc, timeoutMs: 20 });
  void stop("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(proc.exits, [1]);
});
