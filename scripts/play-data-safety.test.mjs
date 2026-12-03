// Guards docs/play-data-safety.md against drifting from the code it describes.
// Checks only what can be checked mechanically: the file exists, every repo path it cites
// exists, the Amplitude scope it states matches PRIVACY_OPTIONS, and the no-ads claim holds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = readFileSync(path.join(root, "docs", "play-data-safety.md"), "utf8");
const privacySource = readFileSync(path.join(root, "src", "lib", "amplitude-privacy.ts"), "utf8");

function block(source, name) {
  const start = source.indexOf(`${name}: {`);
  assert.notEqual(start, -1, `${name} block missing from source`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${name} block did not close`);
}

function flags(body) {
  const out = {};
  for (const m of body.matchAll(/(\w+)\s*:\s*(true|false)\b/g)) out[m[1]] = m[2] === "true";
  return out;
}

test("the data-safety draft exists and states the Amplitude scope", () => {
  assert.ok(existsSync(path.join(root, "docs", "play-data-safety.md")));
  assert.match(doc, /page views and sessions only/i);
});

test("every repo path the draft cites exists", () => {
  const cited = new Set();
  for (const m of doc.matchAll(/`((?:src|cloud|scripts|landing|migrations|docs)\/[^`\s]+)`/g)) {
    cited.add(m[1]);
  }
  assert.ok(cited.size > 10, "expected the draft to cite several source files");
  const missing = [...cited].filter((rel) => !existsSync(path.join(root, rel)));
  assert.deepEqual(missing, [], `draft cites paths that do not exist: ${missing.join(", ")}`);
});

test("PRIVACY_OPTIONS still matches the scope the draft describes", () => {
  const autocapture = flags(block(privacySource, "autocapture"));
  const enabled = Object.keys(autocapture).filter((key) => autocapture[key]).sort();
  assert.deepEqual(enabled, ["pageViews", "sessions"]);

  const tracking = flags(block(privacySource, "trackingOptions"));
  assert.equal(tracking.ipAddress, false);

  assert.match(privacySource, /enableDiagnostics:\s*false/);
  assert.match(privacySource, /fetchRemoteConfig:\s*false/);
});

test("failed storage deletes are logged, not silently swallowed, as the draft states", () => {
  const drive = readFileSync(path.join(root, "cloud", "src", "drive.mjs"), "utf8");
  assert.doesNotMatch(drive, /catch\(\s*\(\)\s*=>\s*undefined\s*\)/, "a silent catch would hide orphaned bytes");
  const logged = "blob delete failed; bytes may be orphaned";
  assert.ok(drive.includes(logged), "discardBlob must log the failed delete");
  assert.ok(doc.includes(logged), "the draft must cite the exact log message");
});

test("the draft's version-history deletion claim matches drive.mjs", () => {
  const drive = readFileSync(path.join(root, "cloud", "src", "drive.mjs"), "utf8");
  const deleteFn = drive.slice(drive.indexOf("async function deleteObject("), drive.indexOf("async function createShare("));
  assert.match(deleteFn, /from versions where/, "deleteObject must read the version rows");
  assert.match(deleteFn, /delete from versions where/, "deleteObject must delete the version rows");
  assert.match(deleteFn, /discardBlob\(storage, tenant\.id, versionBlob/, "deleteObject must discard each version blob");
  assert.doesNotMatch(doc, /does not remove those version blobs/, "the draft must not say version blobs survive a delete");
});

test("no advertising SDK is present, so the draft's no-ads answers hold", () => {
  const sourceExt = /\.(ts|tsx|js|jsx|mjs|cjs|html|json)$/;
  const adSdk = /admob|adsense|googletag|GoogleMobileAds|userMessagingPlatform/i;
  const hits = [];
  const skip = new Set(["node_modules", ".vercel", ".tanstack", ".git", "i18n"]);
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (sourceExt.test(name) && adSdk.test(readFileSync(full, "utf8"))) hits.push(full);
    }
  };
  walk(path.join(root, "src"));
  walk(path.join(root, "cloud"));
  walk(path.join(root, "landing", "public"));
  assert.deepEqual(hits, []);
});
