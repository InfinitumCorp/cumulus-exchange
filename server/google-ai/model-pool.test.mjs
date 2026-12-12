import { test } from "node:test";
import assert from "node:assert";
import { createModelPool, HttpError, NON_CHAT } from "./model-pool.mjs";

test("NON_CHAT regex matches embed, tts, image models", () => {
  assert.ok(NON_CHAT.test("text-embedding-3-small"));
  assert.ok(NON_CHAT.test("tts-1"));
  assert.ok(NON_CHAT.test("dall-e-3"));
  assert.ok(!NON_CHAT.test("gpt-4o"));
  assert.ok(!NON_CHAT.test("claude-3-5-sonnet"));
});

test("modelPool smart tier calls model and returns text", async () => {
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["model-a"],
    fast: ["model-b"],
    call: async (m, msgs) => {
      calls.push({ m, msgs });
      return "Hello from " + m;
    },
  });

  const res = await pool([{ role: "user", content: "hi" }]);
  assert.strictEqual(res, "Hello from model-a");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].m, "model-a");
});

test("modelPool fast tier uses fast list", async () => {
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["model-a"],
    fast: ["model-b"],
    call: async (m) => {
      calls.push(m);
      return "Fast " + m;
    },
  });

  const res = await pool([{ role: "user", content: "hi" }], { tier: "fast" });
  assert.strictEqual(res, "Fast model-b");
  assert.deepStrictEqual(calls, ["model-b"]);
});

test("modelPool failover to next model on 500 error", async () => {
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["bad-model", "good-model"],
    fast: [],
    call: async (m) => {
      calls.push(m);
      if (m === "bad-model") throw new HttpError(500, "Server Error");
      return "Success from " + m;
    },
    now: () => 1000,
  });

  const res = await pool([{ role: "user", content: "hi" }]);
  assert.strictEqual(res, "Success from good-model");
  assert.deepStrictEqual(calls, ["bad-model", "good-model"]);
});

test("modelPool throws when all models fail", async () => {
  const pool = createModelPool({
    smart: ["model-1"],
    fast: [],
    call: async () => {
      throw new HttpError(503, "Service Unavailable");
    },
  });

  await assert.rejects(async () => {
    await pool([{ role: "user", content: "hi" }]);
  }, /Service Unavailable|Provider returned 503/);
});

test("modelPool skips a 429-cooled model until the cool-down ends", async () => {
  let t = 1000;
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["a", "b"], fast: [], now: () => t,
    call: async (m) => {
      calls.push(m);
      if (m === "a" && calls.length === 1) throw new HttpError(429, "rate limited");
      return m;
    },
  });
  assert.strictEqual(await pool([]), "b");
  assert.strictEqual(await pool([]), "b"); // a still cooling
  t += 60_001;
  assert.strictEqual(await pool([]), "a");
  assert.deepStrictEqual(calls, ["a", "b", "b", "a"]);
});

test("modelPool honours Retry-After and cools zero-quota models for a day", async () => {
  let t = 0;
  /** @type {any[]} */
  const seen = [];
  const pool = createModelPool({
    smart: ["q", "r", "ok"], fast: [], now: () => t,
    call: async (m) => {
      seen.push(m);
      if (m === "q") throw new HttpError(429, "Quota exceeded, limit: 0");
      if (m === "r") throw new HttpError(503, "busy", 5);
      return m;
    },
  });
  assert.strictEqual(await pool([]), "ok");
  t = 5_001;
  seen.length = 0;
  await pool([]);
  assert.deepStrictEqual(seen, ["r", "ok"]); // r back after 5 s, q still out
  t = 86_400_000 - 1;
  seen.length = 0;
  await pool([]);
  assert.ok(!seen.includes("q"));
  t = 86_400_001;
  seen.length = 0;
  await pool([]);
  assert.deepStrictEqual(seen, ["q", "ok"]); // q back; r re-cooled at day-1
});

test("modelPool rethrows a plain 4xx without trying other models", async () => {
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["a", "b"], fast: [],
    call: async (m) => { calls.push(m); throw new HttpError(400, "bad request"); },
  });
  await assert.rejects(pool([]), /Provider returned 400/);
  assert.deepStrictEqual(calls, ["a"]);
});

test("modelPool treats an empty answer as a failure and moves on", async () => {
  const pool = createModelPool({
    smart: ["blank", "real"], fast: [],
    call: async (m) => (m === "blank" ? "   " : "text"),
  });
  assert.strictEqual(await pool([]), "text");
});

test("modelPool auto lists filter non-chat models and are cached", async () => {
  let discovered = 0;
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: "auto", fast: "auto", now: () => 0,
    discover: async () => { discovered++; return ["text-embedding-004", "chat-1"]; },
    call: async (m) => { calls.push(m); return "x"; },
  });
  await pool([]);
  await pool([], { tier: "fast" });
  assert.deepStrictEqual(calls, ["chat-1", "chat-1"]);
  assert.strictEqual(discovered, 1);
});

test("modelPool rethrows immediately when the request is aborted", async () => {
  const ac = new AbortController();
  /** @type {any[]} */
  const calls = [];
  const pool = createModelPool({
    smart: ["a", "b"], fast: [],
    call: async (m) => { calls.push(m); ac.abort(); throw new Error("aborted"); },
  });
  await assert.rejects(pool([], { signal: ac.signal }), /aborted/);
  assert.deepStrictEqual(calls, ["a"]);
});

test("modelPool with nothing to try reports no model", async () => {
  const pool = createModelPool({ smart: [], fast: [], call: async () => "x" });
  await assert.rejects(pool([]), /No model is available/);
});
