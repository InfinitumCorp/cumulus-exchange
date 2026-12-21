import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callConjure } from "./conjure-core.ts";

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
  });
});
