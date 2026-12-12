import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { askScalvsFor } from "./scalvs-core.ts";
import { mentionIn } from "./mentions.ts";
import { createUserLimiter, SLOW_DOWN } from "./user-limit.ts";

const ENV = { OPENCLAW_GATEWAY_URL: "https://claw.test", OPENCLAW_GATEWAY_TOKEN: "tok_secret", OPENCLAW_AGENT: "openclaw/exchange" };

describe("@scalvs / @scalus in the Exchange catalog search", () => {
  it("routes @conjure, @scalvs and @scalus, and ignores @openclaw", () => {
    assert.equal(mentionIn("@conjure will Acme sign by March?"), "conjure");
    assert.equal(mentionIn("@scalvs reply that Friday works"), "scalvs");
    assert.equal(mentionIn("Thanks! @SCALUS file this under Q4"), "scalvs");
    assert.equal(mentionIn("＠scalvs summarise the thread"), "scalvs");
    assert.equal(mentionIn("@openclaw do it"), null);
    assert.equal(mentionIn("write to ops@scalvs.app"), null);
    assert.equal(mentionIn("plain draft"), null);
    assert.equal(mentionIn("@scalvs and @conjure"), "conjure");
  });

  it("sends the task and the thread to the SCALVS agent as this person", async () => {
    const sent: any[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "Friday at 10 works. Booked." } }] }));
    }) as unknown as typeof fetch;
    const out = await askScalvsFor(ENV, { text: "@scalvs book Friday with Ada", context: "Ada: does Friday work?", user: "u_1" }, { fetch: fetchImpl });
    assert.deepEqual(out, { mention: true, text: "Friday at 10 works. Booked.", agent: "openclaw/exchange" });
    assert.equal(sent[0].user, "exchange:u_1");
    assert.equal(sent[0].model, "openclaw/exchange");
    assert.equal(sent[0].messages[0].content, "Ada: does Friday work?");
    assert.equal(sent[0].messages[1].content, "book Friday with Ada");
    assert.ok(!JSON.stringify(out).includes("tok_secret"));
  });

  it("is off until configured and says how to connect", async () => {
    const out = await askScalvsFor({}, { text: "@scalvs book Friday", user: "u_1" });
    assert.match(out.error ?? "", /OPENCLAW_GATEWAY_URL/);
  });

  it("asks for a task after a bare @scalvs", async () => {
    const out = await askScalvsFor(ENV, { text: "@scalvs", user: "u_1" }, { fetch: (async () => new Response("{}")) as unknown as typeof fetch });
    assert.match(out.error ?? "", /Tell SCALVS what to do/);
  });
});

describe("@scalvs and @search when the upstream breaks", () => {
  const boom = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  const notJson = (async () => new Response("<html>bad gateway</html>", { status: 200 })) as unknown as typeof fetch;
  it("answers with an error instead of throwing", async () => {
    for (const f of [boom, notJson]) {
      const out = await askScalvsFor(ENV, { text: "@scalvs do it", user: "u_1" }, { fetch: f });
      assert.equal(typeof out.error, "string");
    }
  });
});

describe("@scalvs and @conjure are limited per person", () => {
  it("allows perMinute calls a minute and `concurrent` at once, per person", () => {
    let clock = 0;
    const limit = createUserLimiter({ perMinute: 3, concurrent: 2, now: () => clock });
    const a = limit.acquire("u_1");
    const b = limit.acquire("u_1");
    assert.ok(a && b);
    assert.equal(limit.acquire("u_1"), null, "a third call while two run is refused");
    assert.ok(limit.acquire("u_2"), "another person is not affected");
    a!();
    a!(); // releasing twice frees one slot only
    const c = limit.acquire("u_1");
    assert.ok(c, "a slot freed by a finished call is reused");
    b!();
    c!();
    assert.equal(limit.acquire("u_1"), null, "three calls in this minute already");
    clock = 60_001;
    assert.ok(limit.acquire("u_1"), "the window moves on");
  });

  it("askScalvsFor refuses a task over the limit without calling the gateway, and frees the slot after a call", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ choices: [{ message: { content: "done" } }] }));
    }) as unknown as typeof fetch;
    const limiter = createUserLimiter({ perMinute: 2, concurrent: 1 });
    assert.equal((await askScalvsFor(ENV, { text: "@scalvs one", user: "u_9" }, { fetch: fetchImpl, limiter })).text, "done");
    assert.equal((await askScalvsFor(ENV, { text: "@scalvs two", user: "u_9" }, { fetch: fetchImpl, limiter })).text, "done");
    const third = await askScalvsFor(ENV, { text: "@scalvs three", user: "u_9" }, { fetch: fetchImpl, limiter });
    assert.equal(third.error, SLOW_DOWN);
    assert.equal(calls, 2);
    // Text without @scalvs never reaches the gateway and does not count.
    assert.deepEqual(await askScalvsFor(ENV, { text: "plain", user: "u_9" }, { fetch: fetchImpl, limiter }), { mention: false });
  });

  it("a limiter without a concurrency cap keeps no running count, and forgets people idle for a minute", () => {
    let clock = 0;
    const limit = createUserLimiter({ perMinute: 6, now: () => clock });
    for (let i = 0; i < 10_001; i++) assert.ok(limit.acquire(`u_${i}`));
    assert.equal(limit.tracked().running, 0, "calls that are never released leave nothing behind");
    clock = 30_000;
    assert.ok(limit.acquire("busy"));
    assert.ok(limit.acquire("busy"));
    clock = 61_000;
    assert.ok(limit.acquire("late"));
    // The idle 10,001 are dropped; "busy" (calls 31 s ago) keeps its window instead of being cleared.
    assert.deepEqual(limit.tracked(), { recent: 2, running: 0 });
    for (let i = 0; i < 4; i++) assert.ok(limit.acquire("busy"));
    assert.equal(limit.acquire("busy"), null, "busy is still limited after the prune");
  });
});
