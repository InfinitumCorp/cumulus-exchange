import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callConjure, parseConjureInput, parseConjureTicket } from "./conjure-core.ts";

const req = new Request("https://exchange.local/conjure", { method: "POST" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("callConjure", () => {
  it("passes the user through and returns the reply body", async () => {
    let seen: unknown;
    const reply = await callConjure(async () => async (_r, who) => ((seen = who), json({ mention: true, ticket: "a.b" })), req, "u_1");
    assert.deepEqual(seen, { user: "u_1" });
    assert.deepEqual(reply, { mention: true, ticket: "a.b" });
  });
  it("says unavailable when no route matches", async () => {
    assert.deepEqual(await callConjure(async () => async () => null, req, "u"), { error: "Conjure is unavailable." });
  });
  it("surfaces an upstream error message, or a default", async () => {
    assert.deepEqual(await callConjure(async () => async () => json({ error: "off" }, 503), req, "u"), { error: "off" });
    assert.deepEqual(await callConjure(async () => async () => json({}, 502), req, "u"), { error: "Conjure is unavailable right now." });
  });
  it("turns a throw or a non-JSON reply into an error", async () => {
    const down = { error: "Conjure is unavailable right now." };
    assert.deepEqual(await callConjure(async () => { throw new Error("import failed"); }, req, "u"), down);
    assert.deepEqual(await callConjure(async () => async () => new Response("<html>", { status: 200 }), req, "u"), down);
    for (const body of [null, "text", 5]) assert.deepEqual(await callConjure(async () => async () => json(body), req, "u"), down);
  });
});

describe("callConjure error field", () => {
  it("ignores a non-string error from a failing reply", async () => {
    for (const error of [{ detail: "x" }, 5, ["a"], ""]) {
      const reply = await callConjure(async () => async () => json({ error }, 502), req, "u_1");
      assert.equal(reply.error, "Conjure is unavailable right now.");
    }
  });
});

describe("parseConjureInput", () => {
  it("keeps strings and defaults context", () => {
    assert.deepEqual(parseConjureInput({ text: "hi" }), { text: "hi", context: "" });
  });
  it("truncates text and context", () => {
    const out = parseConjureInput({ text: "a".repeat(9000), context: "b".repeat(30000) });
    assert.equal(out.text.length, 8000);
    assert.equal(out.context.length, 20000);
  });
  it("rejects missing, blank and non-string text", () => {
    for (const bad of [undefined, null, {}, { text: "  " }, { text: {} }, { text: 5 }]) {
      assert.throws(() => parseConjureInput(bad), /Write @conjure/);
    }
  });
  it("drops non-string context", () => {
    assert.equal(parseConjureInput({ text: "q", context: {} }).context, "");
  });
});

describe("parseConjureTicket", () => {
  it("accepts id.signature tickets", () => {
    assert.deepEqual(parseConjureTicket({ ticket: "abc-1_2.XyZ-9" }), { ticket: "abc-1_2.XyZ-9" });
  });
  it("rejects path-escaping, missing and non-string tickets", () => {
    for (const ticket of ["../x.y", "a.b/c", "a.b.c", "nodot", "", undefined, 5, ["a.b"], { toString: () => "a.b" }]) {
      assert.throws(() => parseConjureTicket({ ticket }), /Unknown forecast/, String(ticket));
    }
    assert.throws(() => parseConjureTicket(null), /Unknown forecast/);
  });
});
