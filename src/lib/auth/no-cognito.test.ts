import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SIGN_IN_METHODS_NOTE, SIGN_IN_PROVIDERS } from "./cumulus-id.ts";

// STORE-LAUNCH-RULES §0: no product signs anyone in with Amazon Cognito, and no
// Cognito code, settings, SDK dependency or docs remain. These tests keep it that way.
// Unrelated AWS use (S3, SES) is not matched: the pattern is only cognito or amplify.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FORBIDDEN = /cognito|amplify/i;
const SCANNED_DIRS = ["src", "server", "cloud/src", "scripts", "docs", "landing"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".git", ".output", ".vercel"]);

function isTestFile(file: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

describe("Amazon Cognito is not offered (STORE-LAUNCH-RULES §0)", () => {
  it("offers only the Cumulus ID sign-in choices", () => {
    for (const p of SIGN_IN_PROVIDERS) {
      assert.doesNotMatch(p.providerId, FORBIDDEN);
      assert.doesNotMatch(p.label, FORBIDDEN);
    }
    assert.doesNotMatch(SIGN_IN_METHODS_NOTE, FORBIDDEN);
  });

  it("has no Cognito or Amplify dependency in package.json", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<string, unknown>;
    const names = [
      ...Object.keys((pkg.dependencies ?? {}) as Record<string, string>),
      ...Object.keys((pkg.devDependencies ?? {}) as Record<string, string>),
      ...Object.keys((pkg.optionalDependencies ?? {}) as Record<string, string>),
    ];
    assert.deepEqual(names.filter((n) => FORBIDDEN.test(n)), []);
  });

  it("has no Cognito setting in the env example", () => {
    const env = readFileSync(path.join(repoRoot, ".env.example"), "utf8");
    assert.doesNotMatch(env, /COGNITO_/i);
    assert.doesNotMatch(env, FORBIDDEN);
  });

  it("has no Cognito or Amplify code, config or docs outside tests", () => {
    const hits: string[] = [];
    for (const dir of SCANNED_DIRS) {
      const abs = path.join(repoRoot, dir);
      try {
        statSync(abs);
      } catch {
        continue;
      }
      for (const file of listFiles(abs)) {
        if (isTestFile(file)) continue;
        if (!/\.(tsx?|jsx?|mjs|cjs|json|md|mdx|css|html|ya?ml|sql)$/.test(file)) continue;
        if (FORBIDDEN.test(readFileSync(file, "utf8"))) hits.push(path.relative(repoRoot, file));
      }
    }
    assert.deepEqual(hits, []);
  });
});
