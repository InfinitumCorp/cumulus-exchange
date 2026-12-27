import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { call, fixture } from "./helpers.mjs";

/** http.request will not send these, so write the request line by hand. */
function raw(port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    const chunks = [];
    socket.setTimeout(5000, () => socket.destroy(new Error(`no answer for ${target}`)));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

// The handler is async, so a throw outside its try block is an unhandled rejection: one
// unauthenticated request line would stop the whole Drive process.
test("a request target that does not parse as a URL is a 400, and the server keeps serving", async (t) => {
  const f = await fixture(t);
  for (const target of ["//[", "//a:b", "http://[", "//:99999"]) {
    const answer = await raw(f.port, target);
    assert.match(answer, /^HTTP\/1\.1 400 /, target);
    assert.match(answer, /"code":"InvalidRequest"/, target);
  }
  const health = await call(f.port, { path: "/healthz" });
  assert.equal(health.status, 200);
});
