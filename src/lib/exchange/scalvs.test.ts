import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { askScalvsFor } from "./scalvs-core.ts";
import { mentionIn } from "./mentions.ts";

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

  it("treats a JSON null or non-object gateway reply as an error, not a reply", async () => {
    for (const body of ["null", "[]", '"ok"', "7"]) {
      const f = (async () => new Response(body)) as unknown as typeof fetch;
      const out = await askScalvsFor(ENV, { text: "@scalvs do it", user: "u_1" }, { fetch: f });
      assert.equal(typeof out.error, "string", body);
      assert.equal(out.text, undefined, body);
    }
  });

  it("ignores a non-string or empty error field on a failing reply", async () => {
    for (const error of [{ detail: "x" }, 5, ["a"], ""]) {
      const f = (async () => new Response(JSON.stringify({ error }), { status: 502 })) as unknown as typeof fetch;
      const out = await askScalvsFor(ENV, { text: "@scalvs do it", user: "u_1" }, { fetch: f });
      assert.equal(typeof out.error, "string", JSON.stringify(error));
      assert.equal(out.text, undefined);
    }
  });

  it("never leaks the gateway token or upstream text into the error", async () => {
    const leaky = (async () => new Response(JSON.stringify({ error: { message: "bad key tok_secret at claw.test" } }), { status: 502 })) as unknown as typeof fetch;
    const out = await askScalvsFor(ENV, { text: "@scalvs do it", user: "u_1" }, { fetch: leaky });
    assert.equal(typeof out.error, "string");
    assert.equal(out.text, undefined);
    assert.doesNotMatch(out.error ?? "", /tok_secret|claw\.test/);
  });
});
