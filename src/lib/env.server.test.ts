import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { env, isWorkspacePreview } from "./env.server.ts";

const saved = { K: process.env.TEST_ENV_KEY, P: process.env.GROK_PROJECT_ID };

afterEach(() => {
  for (const [name, v] of [["TEST_ENV_KEY", saved.K], ["GROK_PROJECT_ID", saved.P]] as const) {
    if (v === undefined) delete process.env[name];
    else process.env[name] = v;
  }
});

test("env trims values and treats unset, empty and blank as undefined", () => {
  delete process.env.TEST_ENV_KEY;
  assert.equal(env("TEST_ENV_KEY"), undefined);
  process.env.TEST_ENV_KEY = "";
  assert.equal(env("TEST_ENV_KEY"), undefined);
  process.env.TEST_ENV_KEY = "  \t ";
  assert.equal(env("TEST_ENV_KEY"), undefined);
  process.env.TEST_ENV_KEY = "  value ";
  assert.equal(env("TEST_ENV_KEY"), "value");
});

test("isWorkspacePreview is true only when GROK_PROJECT_ID is missing or blank", () => {
  delete process.env.GROK_PROJECT_ID;
  assert.equal(isWorkspacePreview(), true);
  process.env.GROK_PROJECT_ID = "   ";
  assert.equal(isWorkspacePreview(), true);
  process.env.GROK_PROJECT_ID = "proj_123";
  assert.equal(isWorkspacePreview(), false);
});
