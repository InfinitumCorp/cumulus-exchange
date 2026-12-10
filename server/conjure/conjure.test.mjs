import assert from "node:assert/strict";
import { test } from "node:test";
import { ConjureApiError, createConjure, createConjureRoutes } from "./conjure.mjs";

/** @param {Request} request @param {(request: Request, ctx: { user: string }) => Promise<Response | null>} handle */
async function ask(handle, request) {
  const res = await handle(request, { user: "u_1" });
  assert.ok(res);
  return res;
}

/** @param {BodyInit} body */
const post = (body) =>
  new Request("http://x/api/conjure", /** @type {RequestInit} */ ({ method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" }));

test("a stalled Conjure host times out as a 504, not a hang", async () => {
  /** @type {(url: unknown, init: { signal: AbortSignal }) => Promise<Response>} */
  const stall = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: /** @type {any} */ (stall), callTimeoutMs: 50 });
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
  const res = await ask(handle, post(JSON.stringify({ text: "@conjure will it rain?" })));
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

test("an oversized or chunked-oversized body is a 413; bad JSON is a 400", async () => {
  const conjure = createConjure({ url: "https://conjure.test", key: "k", fetch: async () => new Response("{}") });
  const handle = createConjureRoutes({ conjure, secret: "s".repeat(32) });
  const big = JSON.stringify({ text: "@conjure x", context: "a".repeat(300 * 1024) });
  assert.equal((await ask(handle, post(big))).status, 413);
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(big));
      c.close();
    },
  });
  assert.equal((await ask(handle, post(stream))).status, 413);
  assert.equal((await ask(handle, post("{nope"))).status, 400);
});
