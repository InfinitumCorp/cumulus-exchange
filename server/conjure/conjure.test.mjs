import assert from "node:assert/strict";
import { test } from "node:test";
import { ConjureApiError, createConjure, createConjureRoutes } from "./conjure.mjs";

test("a stalled Conjure host times out as a 504, not a hang", async () => {
  const stall = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: stall, callTimeoutMs: 50 });
  const err = await conjure.get("p1").catch((e) => e);
  assert.ok(err instanceof ConjureApiError);
  assert.equal(err.status, 504);
});

test("a network failure is a 502 ConjureApiError, and routes answer 502", async () => {
  const refused = async () => {
    throw new TypeError("fetch failed");
  };
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: refused });
  const err = await conjure.get("p1").catch((e) => e);
  assert.ok(err instanceof ConjureApiError);
  assert.equal(err.status, 502);
  const handle = createConjureRoutes({ conjure, secret: "s".repeat(32) });
  const res = await handle(
    new Request("http://x/api/conjure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "@conjure will it rain?" }),
    }),
    { user: "u_1" },
  );
  assert.equal(res.status, 502);
});

test("a non-string upstream error becomes a plain message", async () => {
  const conjure = createConjure({
    url: "https://conjure.test",
    key: "k",
    fetch: async () => new Response(JSON.stringify({ error: { detail: "x" } }), { status: 500 }),
  });
  const err = await conjure.get("p1").catch((e) => e);
  assert.equal(err.message, "Conjure API 500");
});
