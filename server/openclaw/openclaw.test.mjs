import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenClawRoutes } from "./openclaw.mjs";

const post = (body, headers = { "content-type": "application/json" }) =>
  new Request("http://x/api/openclaw", { method: "POST", headers, body, duplex: "half" });

test("routes need a signed-in user and refuse non-JSON", async () => {
  const handle = createOpenClawRoutes();
  assert.equal(await handle(new Request("http://x/other")), null);
  assert.equal((await handle(post("{}"))).status, 401);
  assert.equal((await handle(post("{}", { "content-type": "text/plain" }), { user: "u" })).status, 415);
});

test("an oversized body (declared or streamed) is a 413; bad JSON is a 400", async () => {
  const handle = createOpenClawRoutes();
  const big = JSON.stringify({ text: "hi", context: "a".repeat(300 * 1024) });
  assert.equal((await handle(post(big), { user: "u" })).status, 413);
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(big));
      c.close();
    },
  });
  assert.equal((await handle(post(stream), { user: "u" })).status, 413);
  assert.equal((await handle(post("{nope"), { user: "u" })).status, 400);
});

test("text without a mention answers mention:false", async () => {
  const handle = createOpenClawRoutes();
  const plain = await handle(post(JSON.stringify({ text: "hello" })), { user: "u" });
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { mention: false });
});
