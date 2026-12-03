import assert from "node:assert/strict";
import { test } from "node:test";
import { PRIVACY_OPTIONS, pickAmplitudeApiKey } from "./amplitude-privacy.ts";

test("only page views and sessions are autocaptured", () => {
  const enabled = Object.entries(PRIVACY_OPTIONS.autocapture)
    .filter(([, on]) => on === true)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(enabled, ["pageViews", "sessions"]);
});

test("IP address, remote config and diagnostics stay off", () => {
  assert.equal(PRIVACY_OPTIONS.trackingOptions.ipAddress, false);
  assert.equal(PRIVACY_OPTIONS.fetchRemoteConfig, false);
  assert.equal(PRIVACY_OPTIONS.remoteConfig.fetchRemoteConfig, false);
  assert.equal(PRIVACY_OPTIONS.enableDiagnostics, false);
});

test("the build-time key wins when set, otherwise the bundled public key is used", () => {
  const bundled = "756c0bc80c5cb27386bfd7b2b13196c8";
  assert.equal(pickAmplitudeApiKey("env-key-0123456789", bundled), "env-key-0123456789");
  assert.equal(pickAmplitudeApiKey(undefined, bundled), bundled);
  assert.equal(pickAmplitudeApiKey("", bundled), bundled);
});

test("a missing or too-short key starts nothing", () => {
  assert.equal(pickAmplitudeApiKey(undefined, ""), null);
  assert.equal(pickAmplitudeApiKey("short", "tiny"), null);
});
