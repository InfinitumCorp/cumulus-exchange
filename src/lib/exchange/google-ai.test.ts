import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chainChats, createGoogleAi, googleAiFromEnv, rankModels } from "../../../server/google-ai/google-ai.mjs";
import { chatFromEnv } from "../../../server/search/search.mjs";

const m = (name: string) => ({ name: `models/${name}`, supportedGenerationMethods: ["generateContent"] });
const LIST = {
  models: [
    m("gemini-4-hydrogen"), m("gemini-3.8-flash"), m("gemini-3.1-pro-preview"), m("gemini-pro-latest"), m("gemini-flash-latest"),
    m("gemini-3.5-flash-lite"), m("gemini-flash-lite-latest"), m("gemma-4-31b-it"), m("gemma-4-26b-a4b-it"),
    m("gemini-3.1-flash-tts"), m("gemini-embedding-001"), m("gemini-3-pro-image"), m("gemini-live-3-flash"), m("nano-banana-pro"),
    m("lyria-3"), m("gemini-omni-flash"), m("gemini-3-flash-transcribe"), m("gemini-robotics-er-1"), m("gemini-3-computer-use"),
    m("antigravity-1"), m("deep-research-pro"), m("gemini-3-pro-customtools"), m("gemini-audio-flash"),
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
  it("ranks smart and fast tiers and drops non-chat models", () => {
    const r = rankModels(LIST);
    assert.deepEqual(r.smart, ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview", "gemini-pro-latest", "gemma-4-31b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it"]);
    assert.deepEqual(r.fast, ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it", "gemma-4-31b-it", "gemini-3.8-flash", "gemini-flash-latest"]);
    for (const id of [...r.smart, ...r.fast]) assert.doesNotMatch(id, /tts|image|nano|lyria|omni|transcri|robotics|computer-use|antigravity|deep-research|customtools|embed|live|audio/);
  });

  it("is absent without a key", () => {
    assert.equal(googleAiFromEnv({}), null);
    assert.equal(chatFromEnv({}), null);
  });

  it("cools a zero-quota 429 for 24 h and a 503 for about 60 s", async () => {
    let t = 0;
    const { f, calls } = mock((url, b) => list(url) ?? (b.model === "gemini-4-hydrogen" ? new Response("high demand", { status: 503 })
      : b.model === "gemini-3.8-flash" || b.model === "gemini-flash-latest" ? new Response("quota exceeded, limit: 0", { status: 429 }) : ok("hi")));
    const g = createGoogleAi({ apiKey: "k", fetch: f, now: () => t });
    assert.equal(await g.chat([{ role: "user", content: "x" }]), "hi");
    assert.deepEqual(calls, ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview"]);
    t = 61_000; // 503 over, zero quota still cooling
    calls.length = 0;
    await g.chat([{ role: "user", content: "x" }]);
    assert.deepEqual(calls.slice(0, 2), ["gemini-4-hydrogen", "gemini-3.1-pro-preview"]);
    t = 86_400_000 + 61_000;
    calls.length = 0;
    await g.chat([{ role: "user", content: "x" }]);
    assert.equal(calls[1], "gemini-3.8-flash");
  });

  it("strips a leading Gemma thought block, whole and streamed", async () => {
    const think = mock((url) => list(url) ?? ok("<thought>plan it</thought>\nThe answer."));
    assert.equal(await createGoogleAi({ apiKey: "k", fetch: think.f, smartModel: "gemma-4-31b-it" }).chat([{ role: "user", content: "x" }]), "The answer.");
    const sse = (c: string) => `data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: c } }] })}\n\n`;
    const body = ["<tho", "ught>hmm</thou", "ght> Hel", "lo"].map(sse).join("") + "data: [DONE]\n\n";
    const st = mock((url) => list(url) ?? new Response(body));
    const res = await createGoogleAi({ apiKey: "k", fetch: st.f, smartModel: "gemma-4-31b-it" }).complete({ messages: [], stream: true });
    const text = [...(await res.text()).matchAll(/"content":"([^"]*)"/g)].map((x) => x[1]).join("");
    assert.equal(text, "Hello");
  });

  it("fails over on 429 to the next model", async () => {
    const { f, calls } = mock((url, b) => list(url) ?? (b.model === "gemini-4-hydrogen" ? new Response("RESOURCE_EXHAUSTED", { status: 429, headers: { "retry-after": "30" } }) : ok("hi")));
    const g = createGoogleAi({ apiKey: "k", fetch: f });
    assert.equal(await g.chat([{ role: "user", content: "x" }]), "hi");
    assert.deepEqual(calls, ["gemini-4-hydrogen", "gemini-3.8-flash"]);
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
  it("stops on a non-retryable 400 and rejects an empty answer", async () => {
    const bad = mock((url) => list(url) ?? new Response("bad request", { status: 400 }));
    await assert.rejects(createGoogleAi({ apiKey: "k", fetch: bad.f }).chat([{ role: "user", content: "x" }]), /returned 400/);
    assert.equal(bad.calls.length, 1);
    const empty = mock((url) => list(url) ?? ok("<thought>only thinking</thought>"));
    await assert.rejects(createGoogleAi({ apiKey: "k", fetch: empty.f, smartModel: "gemma-4-31b-it" }).chat([{ role: "user", content: "x" }]), /empty answer/);
  });

  it("reads GEMINI_MODELS_JSON as a JSON array or a comma list", async () => {
    for (const raw of ['["m-a","m-b"]', "m-a, m-b"]) {
      const { f, calls } = mock((url) => (url.includes("/models") ? new Response("", { status: 500 }) : calls.length > 1 ? ok("ok") : new Response("x", { status: 503 })));
      await googleAiFromEnv({ GEMINI_API_KEY: "k", GEMINI_MODELS_JSON: raw }, { fetch: f })!.chat([{ role: "user", content: "x" }]);
      assert.deepEqual(calls, ["m-a", "m-b"]);
    }
  });
});

describe("chainChats", () => {
  type Chat = (messages: unknown, options?: { signal?: AbortSignal }) => Promise<string>;
  const msgs = [{ role: "user", content: "x" }];
  const chain = <T extends Chat>(e: { name: string; chat: T }[], o?: string) => chainChats<Chat>(e, o)!;
  it("returns null for no callers and the bare caller for one", () => {
    assert.equal(chainChats([{ name: "a", chat: null }], undefined), null);
    const chat = async () => "a";
    assert.equal(chainChats([{ name: "a", chat }], undefined), chat);
  });

  it("orders by AI_PROVIDER_ORDER, appends unnamed callers, and falls through errors", async () => {
    const seen: string[] = [];
    const mk = (name: string, fail: boolean) => ({ name, chat: async () => { seen.push(name); if (fail) throw new Error(name); return name; } });
    const c = chain([mk("ai", false), mk("google", true), mk("omniroute", true)], " Google , nope,omniroute");
    assert.equal(await c(msgs, {}), "ai");
    assert.deepEqual(seen, ["google", "omniroute", "ai"]);
  });

  it("throws the last error, but rethrows immediately once aborted", async () => {
    const boom = (n: string) => ({ name: n, chat: async () => { throw new Error(n); } });
    await assert.rejects(chain([boom("a"), boom("b")], "a,b")(msgs, {}), /b/);
    const ac = new AbortController();
    ac.abort();
    let second = false;
    await assert.rejects(chain([boom("a"), { name: "b", chat: async () => { second = true; return "b"; } }], "a,b")(msgs, { signal: ac.signal }), /a/);
    assert.equal(second, false);
  });
});
