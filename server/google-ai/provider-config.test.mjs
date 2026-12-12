import { test } from "node:test";
import assert from "node:assert";
import { validateEntry, parseProviders } from "./provider-config.mjs";

test("validateEntry valid openai entry", () => {
  const entry = validateEntry({
    name: "openai-main",
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "KEY_ENV",
    smart: ["gpt-4o"],
  });
  assert.strictEqual(entry.name, "openai-main");
  assert.strictEqual(entry.kind, "openai");
  assert.deepStrictEqual(entry.smart, ["gpt-4o"]);
  assert.strictEqual(entry.enabled, true);
});

test("validateEntry rejects secret in json", () => {
  assert.throws(() => {
    validateEntry({
      name: "bad",
      kind: "openai",
      apiKey: "sk-secret123",
    });
  }, /would store a secret/);
});

test("validateEntry rejects invalid name", () => {
  assert.throws(() => {
    validateEntry({
      name: "UPPER CASE",
      kind: "openai",
    });
  }, /must be 1-32 letters/);
});

test("parseProviders returns empty array for empty env", () => {
  const { entries, warnings } = parseProviders({});
  assert.deepStrictEqual(entries, []);
  assert.deepStrictEqual(warnings, []);
});

test("parseProviders parses valid JSON array", () => {
  const json = JSON.stringify([
    {
      name: "my-openai",
      kind: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "KEY_ENV",
      smart: ["gpt-4o"],
    },
  ]);
  const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: json });
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].name, "my-openai");
  assert.deepStrictEqual(warnings, []);
});

test("parseProviders catches invalid JSON and adds warning", () => {
  const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: "not-json" });
  assert.deepStrictEqual(entries, []);
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].includes("not valid JSON"));
});

test("validateEntry rejects secret headers and literal keys in apiKeyEnv", () => {
  const base = { name: "p", kind: "openai", baseUrl: "https://x.example/v1", smart: ["m"] };
  assert.throws(() => validateEntry({ ...base, headers: { Authorization: "Bearer z" } }), /header "Authorization"/);
  assert.throws(() => validateEntry({ ...base, apiKeyEnv: "sk-abc-123" }), /NAME of an env var/);
  assert.throws(() => validateEntry({ ...base, token: "t" }), /would store a secret/);
});

test("validateEntry baseUrl rules: https, no credentials/query, http only for localhost", () => {
  const e = (/** @type {string} */ baseUrl) => validateEntry({ name: "p", kind: "openai", baseUrl, smart: ["m"] });
  assert.throws(() => e("http://api.example.com/v1"), /must be https/);
  assert.throws(() => e("https://u:p@api.example.com/v1"), /credentials/);
  assert.throws(() => e("https://api.example.com/v1?key=1"), /credentials or a query/);
  assert.throws(() => e("not a url"), /must be a URL/);
  assert.strictEqual(e("http://localhost:11434/v1/").baseUrl, "http://localhost:11434/v1");
});

test("validateEntry defaults: anthropic baseUrl, priority, smart/fast mirroring", () => {
  const a = validateEntry({ name: "Claude", kind: "anthropic", fast: ["haiku"] });
  assert.strictEqual(a.name, "claude");
  assert.strictEqual(a.baseUrl, "https://api.anthropic.com/v1");
  assert.strictEqual(a.priority, 50);
  assert.deepStrictEqual(a.smart, ["haiku"]);
  assert.throws(() => validateEntry({ name: "x", kind: "openai", baseUrl: "https://a.example" }), /give "smart"/);
  assert.throws(() => validateEntry({ name: "x", kind: "mystery" }), /"kind" must be one of/);
  assert.throws(() => validateEntry({ name: "x", kind: "gemini", priority: "high" }), /"priority"/);
  assert.strictEqual(validateEntry({ name: "g", kind: "gemini" }).kind, "gemini");
});

test("parseProviders drops duplicates and disabled entries with warnings", () => {
  const json = JSON.stringify([
    { name: "g", kind: "gemini" },
    { name: "G", kind: "gemini" },
    { name: "off", kind: "gemini", enabled: false },
    { name: "bad", kind: "openai", apiKey: "sk-1" },
  ]);
  const { entries, warnings } = parseProviders({ AI_PROVIDERS_JSON: json });
  assert.deepStrictEqual(entries.map((x) => x.name), ["g"]);
  assert.strictEqual(warnings.length, 2);
  assert.ok(warnings[0].includes("duplicate"));
  assert.ok(warnings[1].includes("#4 (bad)"));
  assert.ok(!warnings.join(" ").includes("sk-1"));
});

test("parseProviders rejects a non-array and an unreadable file", () => {
  assert.match(parseProviders({ AI_PROVIDERS_JSON: "{}" }).warnings[0], /must be a JSON array/);
  const r = parseProviders({ AI_PROVIDERS_FILE: "/nonexistent/providers.json" });
  assert.deepStrictEqual(r.entries, []);
  assert.deepStrictEqual(r.warnings, ["AI_PROVIDERS_FILE could not be read"]);
});
