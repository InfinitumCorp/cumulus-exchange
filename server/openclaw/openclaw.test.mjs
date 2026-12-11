import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenClawRoutes } from "./openclaw.mjs";

/**
 * @param {BodyInit} body
 * @param {Record<string, string>} [headers]
 */
const post = (body, headers = { "content-type": "application/json" }) =>
  new Request("http://x/api/openclaw", /** @type {RequestInit} */ ({ method: "POST", headers, body, duplex: "half" }));

/** The route's answer for a path it owns (never null). */
async function ask(/** @type {Request} */ request, /** @type {{ user?: string }} */ ctx = {}) {
  const res = await createOpenClawRoutes()(request, ctx);
  assert.ok(res);
  return res;
}

test("routes need a signed-in user and refuse non-JSON", async () => {
  assert.equal(await createOpenClawRoutes()(new Request("http://x/other")), null);
  assert.equal((await ask(post("{}"))).status, 401);
  assert.equal((await ask(post("{}", { "content-type": "text/plain" }), { user: "u" })).status, 415);
});

test("an oversized body (declared or streamed) is a 413; bad JSON is a 400", async () => {
  const big = JSON.stringify({ text: "hi", context: "a".repeat(300 * 1024) });
  assert.equal((await ask(post(big), { user: "u" })).status, 413);
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(big));
      c.close();
    },
  });
  assert.equal((await ask(post(stream), { user: "u" })).status, 413);
  assert.equal((await ask(post("{nope"), { user: "u" })).status, 400);
});

test("text without a mention answers mention:false", async () => {
  const plain = await ask(post(JSON.stringify({ text: "hello" })), { user: "u" });
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { mention: false });
});
