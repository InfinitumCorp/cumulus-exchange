import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createGoogleAi, googleAiFromEnv, rankModels } from "../../../server/google-ai/google-ai.mjs";
import { chatFromEnv } from "../../../server/search/search.mjs";

const m = (name: string) => ({ name: `models/${name}`, supportedGenerationMethods: ["generateContent"] });
const LIST = {
  models: [
    m("gemini-2.5-pro"), m("gemini-3-pro-preview"), m("gemini-2.5-flash"), m("gemini-2.5-flash-lite"),
    m("gemma-3-27b-it"), m("gemma-3-4b-it"),
    m("gemini-2.5-flash-preview-tts"), m("gemini-embedding-001"), m("gemini-2.5-flash-image"), m("gemini-live-2.5-flash"),
    { name: "models/text-embedding", supportedGenerationMethods: ["embedContent"] },
  ],
};
const ok = (text: string) => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));

function mock(handler: (url: string, body: { model?: string }) => Response) {
  const calls: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.model) calls.push(body.model);
    return handler(String(url), body);
  }) as unknown as typeof fetch;
  return { f, calls };
}
const list = (url: string) => (url.includes("/models") ? new Response(JSON.stringify(LIST)) : null);

describe("Google free AI", () => {
  it("ranks smart and fast tiers, preferring stable and dropping non-chat models", () => {
    const r = rankModels(LIST);
    assert.deepEqual(r.smart, ["gemini-2.5-pro", "gemini-3-pro-preview", "gemini-2.5-flash", "gemma-3-27b-it", "gemma-3-4b-it"]);
    assert.deepEqual(r.fast.slice(0, 2), ["gemini-2.5-flash-lite", "gemini-2.5-flash"]);
  });

  it("is absent without a key", () => {
    assert.equal(googleAiFromEnv({}), null);
    assert.equal(chatFromEnv({}), null);
  });

  it("fails over on 429 to the next model", async () => {
    const { f, calls } = mock((url, b) => list(url) ?? (b.model === "gemini-2.5-pro" ? new Response("RESOURCE_EXHAUSTED", { status: 429, headers: { "retry-after": "30" } }) : ok("hi")));
    const g = createGoogleAi({ apiKey: "k", fetch: f });
    assert.equal(await g.chat([{ role: "user", content: "x" }]), "hi");
    assert.deepEqual(calls, ["gemini-2.5-pro", "gemini-3-pro-preview"]);
    await g.chat([{ role: "user", content: "x" }]);
    assert.deepEqual(calls.slice(2), ["gemini-3-pro-preview"]); // pro is cooling
  });

  it("treats a geo-block as failover and cools the host", async () => {
    const { f, calls } = mock((url) => list(url) ?? new Response("User location is not supported for the API use.", { status: 400 }));
    const g = createGoogleAi({ apiKey: "k", fetch: f });
    await assert.rejects(g.chat([{ role: "user", content: "x" }]), /not available in this region/);
    await assert.rejects(g.chat([{ role: "user", content: "x" }]), /unavailable/);
    assert.equal(calls.length, 1);
    // the product's chain falls through to its other providers
    const chat = chatFromEnv({ GEMINI_API_KEY: "k", AI_BASE_URL: "https://ai.test/v1" }, {
      fetch: (async (url: string) => (String(url).startsWith("https://ai.test") ? ok("fallback") : new Response("User location is not supported", { status: 400 }))) as unknown as typeof fetch,
    });
    assert.equal(await chat!([{ role: "user", content: "x" }]), "fallback");
  });

  it("uses the static fallback when the list call fails, and honours pins", async () => {
    const { f, calls } = mock((url) => (url.includes("/models") ? new Response("", { status: 500 }) : ok("ok")));
    await createGoogleAi({ apiKey: "k", fetch: f }).chat([{ role: "user", content: "x" }]);
    assert.deepEqual(calls, ["gemini-flash-latest"]);
    const pinned = mock((url) => list(url) ?? ok("ok"));
    await createGoogleAi({ apiKey: "k", fetch: pinned.f, smartModel: "gemini-9-pro" }).chat([{ role: "user", content: "x" }]);
    assert.deepEqual(pinned.calls, ["gemini-9-pro"]);
  });
});
