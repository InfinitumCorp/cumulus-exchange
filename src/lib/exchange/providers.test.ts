import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseProviders, validateEntry } from "../../../server/google-ai/provider-config.mjs";
import { providersFromEnv } from "../../../server/google-ai/providers.mjs";
import { chatFromEnv } from "../../../server/search/search.mjs";

const MISTRAL = { name: "mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", smart: ["mistral-large-latest"], fast: ["mistral-small-latest"], priority: 20 };
const CLAUDE = { name: "claude", kind: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", smart: ["claude-sonnet-5-5"], priority: 30 };
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers });
const openaiOk = (text: string) => json({ choices: [{ message: { content: text } }] });
const MSGS: Array<{ role: "system" | "user" | "assistant"; content: string }> = [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }];

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
function mock(handler: (c: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const c = { url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : {} };
    calls.push(c);
    return handler(c);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("AI providers by config", () => {
  it("parses entries and skips bad ones with one warning each", () => {
    const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([MISTRAL, { name: "bad", kind: "nope" }, { ...CLAUDE, enabled: false }, { name: "x" }]) });
    assert.deepEqual(entries.map((e) => e.name), ["mistral"]);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /bad.*kind/);
    assert.deepEqual(parseProviders({ AI_PROVIDERS_JSON: "{oops" }).entries, []);
    assert.equal(parseProviders({}).warnings.length, 0);
  });

  it("rejects literal keys and unsafe URLs, and never echoes a key", () => {
    const secret = "sk-live-abcdef123456";
    for (const bad of [{ ...MISTRAL, apiKey: secret }, { ...MISTRAL, apiKeyEnv: secret }, { ...MISTRAL, headers: { Authorization: `Bearer ${secret}` } },
      { ...MISTRAL, baseUrl: "http://api.mistral.ai/v1" }, { ...MISTRAL, baseUrl: `https://u:${secret}@x.test/v1` }]) {
      assert.throws(() => validateEntry(bad), (e: Error) => !e.message.includes(secret));
    }
    const r = parseProviders({ AI_PROVIDERS_JSON: JSON.stringify([{ ...MISTRAL, apiKey: secret }]) });
    assert.equal(r.entries.length, 0);
    assert.ok(!r.warnings.join().includes(secret));
    assert.equal(validateEntry({ name: "ollama", kind: "openai", baseUrl: "http://localhost:11434/v1", smart: "auto" }).smart, "auto");
  });

  it("calls an OpenAI-compatible host with the key from the env var", async () => {
    const { f, calls } = mock(() => openaiOk("bonjour"));
    const { providers } = providersFromEnv({ AI_PROVIDERS_JSON: JSON.stringify([MISTRAL]), MISTRAL_API_KEY: "k1" }, { fetch: f });
    assert.equal(await providers[0].chat(MSGS), "bonjour");
    assert.equal(calls[0].url, "https://api.mistral.ai/v1/chat/completions");
    assert.equal(calls[0].headers.authorization, "Bearer k1");
    assert.equal(calls[0].body.model, "mistral-large-latest");
    await providers[0].chat(MSGS, { tier: "fast" });
    assert.equal(calls[1].body.model, "mistral-small-latest");
  });

  it("maps the neutral format to the Anthropic Messages API", async () => {
    const { f, calls } = mock(() => json({ content: [{ type: "text", text: "hello " }, { type: "text", text: "there" }] }));
    const { providers } = providersFromEnv({ AI_PROVIDERS_JSON: JSON.stringify([CLAUDE]), ANTHROPIC_API_KEY: "k2" }, { fetch: f });
    assert.equal(await providers[0].chat(MSGS), "hello there");
    assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
    assert.equal(calls[0].headers["x-api-key"], "k2");
    assert.equal(calls[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(calls[0].body.system, "be brief");
    assert.deepEqual(calls[0].body.messages, [{ role: "user", content: "hi" }]);
  });

  it("discovers models for a keyless local Ollama with \"auto\", skipping non-chat ones", async () => {
    const { f, calls } = mock((c) => (c.url.endsWith("/models") ? json({ data: [{ id: "nomic-embed-text" }, { id: "llama3.2" }] }) : openaiOk("local")));
    const ollama = { name: "ollama", kind: "openai", baseUrl: "http://localhost:11434/v1", smart: "auto", fast: "auto" };
    const { providers } = providersFromEnv({ AI_PROVIDERS_JSON: JSON.stringify([ollama]) }, { fetch: f });
    assert.equal(await providers[0].chat(MSGS), "local");
    assert.equal(calls.at(-1)!.body.model, "llama3.2");
    assert.equal(calls.at(-1)!.headers.authorization, undefined);
  });

  it("skips a provider whose key env var is unset", () => {
    const r = providersFromEnv({ AI_PROVIDERS_JSON: JSON.stringify([MISTRAL]) });
    assert.equal(r.providers.length, 0);
    assert.match(r.warnings[0], /MISTRAL_API_KEY is not set/);
  });

  it("orders by priority next to the built-ins and fails over to the next provider", async () => {
    const seen: string[] = [];
    const { f } = mock((c) => {
      seen.push(new URL(c.url).hostname);
      if (c.url.startsWith("https://generativelanguage")) return c.url.endsWith("/models?pageSize=200") ? json({ models: [] }) : new Response("User location is not supported", { status: 400 });
      if (c.url.startsWith("https://api.mistral.ai")) return new Response("down", { status: 503 });
      if (c.url.startsWith("https://api.anthropic.com")) return json({ content: [{ type: "text", text: "from claude" }] });
      return openaiOk("from ai");
    });
    const env = { GEMINI_API_KEY: "g", AI_BASE_URL: "https://ai.test/v1", MISTRAL_API_KEY: "m", ANTHROPIC_API_KEY: "a",
      AI_PROVIDERS_JSON: JSON.stringify([{ ...CLAUDE, priority: 30 }, MISTRAL]) };
    const chat = chatFromEnv(env, { fetch: f });
    assert.equal(await chat!(MSGS), "from claude"); // google (10) -> mistral (20) -> claude (30)
    assert.deepEqual([...new Set(seen)], ["generativelanguage.googleapis.com", "api.mistral.ai", "api.anthropic.com"]);
    // AI_PROVIDER_ORDER still overrides priorities.
    seen.length = 0;
    const first = chatFromEnv({ ...env, AI_PROVIDER_ORDER: "ai,claude" }, { fetch: f });
    assert.equal(await first!(MSGS), "from ai");
    assert.deepEqual([...new Set(seen)], ["ai.test"]);
  });
});
