import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { env, isWorkspacePreview } from "./env.server.ts";

const KEYS = ["ENV_TEST_KEY", "GROK_PROJECT_ID"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("env", () => {
  it("trims values", () => {
    process.env.ENV_TEST_KEY = "  value \n";
    assert.equal(env("ENV_TEST_KEY"), "value");
  });

  it("treats unset, empty and whitespace-only as undefined", () => {
    delete process.env.ENV_TEST_KEY;
    assert.equal(env("ENV_TEST_KEY"), undefined);
    process.env.ENV_TEST_KEY = "";
    assert.equal(env("ENV_TEST_KEY"), undefined);
    process.env.ENV_TEST_KEY = "   ";
    assert.equal(env("ENV_TEST_KEY"), undefined);
  });
});

describe("isWorkspacePreview", () => {
  it("is true without GROK_PROJECT_ID (or with a blank one)", () => {
    delete process.env.GROK_PROJECT_ID;
    assert.equal(isWorkspacePreview(), true);
    process.env.GROK_PROJECT_ID = "  ";
    assert.equal(isWorkspacePreview(), true);
  });

  it("is false once the deployer has set GROK_PROJECT_ID", () => {
    process.env.GROK_PROJECT_ID = "proj_123";
    assert.equal(isWorkspacePreview(), false);
  });
});
