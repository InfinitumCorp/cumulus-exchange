import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createConjure,
  formatForecast,
  hasConjureMention,
  parseConjureMention,
} from "../../../server/conjure/conjure.mjs";

describe("parseConjureMention", () => {
  it("reads the question after @conjure", () => {
    assert.deepEqual(parseConjureMention("@conjure will the March launch slip?"), {
      question: "will the March launch slip?",
      context: "",
    });
  });

  it("falls back to the text before the mention when nothing follows", () => {
    assert.deepEqual(parseConjureMention("Will we close Acme by March? @conjure"), {
      question: "Will we close Acme by March?",
      context: "",
    });
  });

  it("keeps the text before the mention as context when a question follows", () => {
    const m = parseConjureMention("Pipeline notes here. @conjure: will Acme sign?");
    assert.equal(m?.question, "will Acme sign?");
    assert.equal(m?.context, "Pipeline notes here.");
  });

  it("returns an empty question for a bare mention", () => {
    assert.deepEqual(parseConjureMention("@conjure"), { question: "", context: "" });
  });

  it("ignores emails and longer handles", () => {
    assert.equal(parseConjureMention("write to a@conjure.com"), null);
    assert.equal(parseConjureMention("ping @conjured today"), null);
  });

  it("returns null for non-strings and text without a mention", () => {
    assert.equal(parseConjureMention(undefined), null);
    assert.equal(parseConjureMention(42), null);
    assert.equal(parseConjureMention("plain message"), null);
  });

  it("collapses whitespace and caps the question at 500 characters", () => {
    const m = parseConjureMention(`@conjure   ${"a  ".repeat(400)}`);
    assert.ok(m);
    assert.ok(m.question.length <= 500);
    assert.ok(!m.question.includes("  "));
  });

  it("hasConjureMention agrees with parseConjureMention", () => {
    assert.equal(hasConjureMention("@conjure ok?"), true);
    assert.equal(hasConjureMention("nothing here"), false);
  });
});

describe("formatForecast", () => {
  it("reports a finished forecast as plain text with drivers and signals", () => {
    const text = formatForecast({
      question: "Will it ship?",
      status: "done",
      round: 3,
      rounds: 3,
      agents: 40,
      poles: { for: "it ships", against: "it slips" },
      report: {
        outcome: "Likely to slip a sprint.",
        forecast: "Slip by one sprint.",
        probability: 0.674,
        confidence: "medium",
        drivers: ["QA backlog", "vendor delay", "scope creep", "extra driver"],
        signals: ["weekly burn-down"],
        assumptions: [],
      },
    } as unknown as Parameters<typeof formatForecast>[0]);
    const lines = text.split("\n");
    assert.equal(lines[0], "Conjure™ forecast: Likely to slip a sprint.");
    assert.equal(lines[1], "67% likely that it ships (medium confidence, 40 agents over 3 rounds).");
    assert.equal(lines[2], "Drivers: QA backlog; vendor delay; scope creep.");
    assert.equal(lines[3], "Watch: weekly burn-down.");
    assert.equal(lines[4], "A simulation is evidence, not proof.");
  });

  it("says when a forecast failed, with the error", () => {
    assert.equal(
      formatForecast({ status: "failed", error: "quota reached" }),
      "Conjure™ couldn't finish this forecast: quota reached.",
    );
  });

  it("shows progress while a forecast is still running", () => {
    assert.equal(
      formatForecast({ status: "running", question: "Will Acme sign?", round: 1, rounds: 4 }),
      'Conjure™ is forecasting "Will Acme sign?" (round 1 of 4).',
    );
  });
});

type Call = { url: string; method: string; auth: string | null; body: unknown };

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      method: init.method ?? "GET",
      auth: headers.authorization ?? null,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("createConjure", () => {
  it("requires a url and a key", () => {
    assert.throws(() => createConjure({ url: "", key: "k" }), /url is required/);
    assert.throws(() => createConjure({ url: "https://c.example", key: "" }), /key is required/);
  });

  it("returns null from handleMention when there is no mention, without calling the service", async () => {
    const { calls, fetchImpl } = fakeFetch([]);
    const conjure = createConjure({ url: "https://c.example/", key: "cjp_test", fetch: fetchImpl });
    assert.equal(await conjure.handleMention("no mention here"), null);
    assert.equal(calls.length, 0);
  });

  it("asks for a question without calling the service when the mention is bare", async () => {
    const { calls, fetchImpl } = fakeFetch([]);
    const conjure = createConjure({ url: "https://c.example", key: "cjp_test", fetch: fetchImpl });
    const out = await conjure.handleMention("@conjure");
    assert.equal(out?.prediction, null);
    assert.match(out?.text ?? "", /Ask Conjure™ a question/);
    assert.equal(calls.length, 0);
  });

  it("starts a prediction with the bearer key and returns it without waiting when wait is false", async () => {
    const { calls, fetchImpl } = fakeFetch([{ body: { id: "p1", status: "queued" } }]);
    const conjure = createConjure({ url: "https://c.example/", key: "cjp_test", fetch: fetchImpl });
    const out = await conjure.handleMention("Deal notes. @conjure will Acme sign?", {
      context: "CRM export",
      user: "u1",
      source: "exchange",
      wait: false,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://c.example/v1/predictions");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, "Bearer cjp_test");
    assert.deepEqual(calls[0].body, {
      question: "will Acme sign?",
      context: "Deal notes.\n\nCRM export",
      user: "u1",
      source: "exchange",
    });
    assert.equal(out?.prediction?.id, "p1");
  });

  it("polls until the prediction is done and formats the reply", async () => {
    const { calls, fetchImpl } = fakeFetch([
      { body: { id: "p2", status: "queued" } },
      { body: { id: "p2", status: "running", round: 1, rounds: 2 } },
      {
        body: {
          id: "p2",
          status: "done",
          question: "will Acme sign?",
          round: 2,
          rounds: 2,
          agents: 10,
          poles: { for: "Acme signs" },
          report: { outcome: "Probably yes.", probability: 0.8, confidence: "high", drivers: [], signals: [] },
        },
      },
    ]);
    const conjure = createConjure({ url: "https://c.example", key: "cjp_test", fetch: fetchImpl, pollMs: 1 });
    const out = await conjure.handleMention("@conjure will Acme sign?");
    assert.equal(calls.length, 3);
    assert.equal(calls[1].url, "https://c.example/v1/predictions/p2");
    assert.equal(calls[1].method, "GET");
    assert.equal(out?.prediction?.status, "done");
    assert.match(out?.text ?? "", /^Conjure™ forecast: Probably yes\./);
    assert.match(out?.text ?? "", /80% likely that Acme signs \(high confidence/);
  });

  it("turns a non-2xx reply into a ConjureApiError carrying the service message", async () => {
    const { fetchImpl } = fakeFetch([{ status: 429, body: { error: "Daily limit reached" } }]);
    const conjure = createConjure({ url: "https://c.example", key: "cjp_test", fetch: fetchImpl });
    await assert.rejects(conjure.predict("will it?"), (err: Error & { status?: number }) => {
      assert.equal(err.name, "ConjureApiError");
      assert.equal(err.status, 429);
      assert.equal(err.message, "Daily limit reached");
      return true;
    });
  });
});
