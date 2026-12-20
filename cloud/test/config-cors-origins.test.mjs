import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";

test("CUMULUS_CORS_ORIGINS tolerates blank entries and falls back when all blank", () => {
  const trimmed = loadConfig({ CUMULUS_CORS_ORIGINS: "https://a.example.com, ,https://b.example.com," });
  assert.deepEqual(trimmed.corsOrigins, ["https://a.example.com", "https://b.example.com"]);
  assert.equal(loadConfig({ CUMULUS_CORS_ORIGINS: " , " }).corsOrigins.length, 4);
});

test("CUMULUS_CORS_ORIGINS still rejects wildcards and paths", () => {
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://*.example.com" }));
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://a.example.com/x" }));
});
