import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionActionLabel, sessionDeviceLabel } from "./sessions.ts";

test("device label names the browser and OS and never echoes the raw user agent", () => {
  const chromeMac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  assert.equal(sessionDeviceLabel(chromeMac), "Chrome on macOS");
  const edgeWindows =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0";
  assert.equal(sessionDeviceLabel(edgeWindows), "Edge on Windows");
  const safariPhone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  assert.equal(sessionDeviceLabel(safariPhone), "Safari on iOS");
  assert.equal(sessionDeviceLabel("curl/8.4.0"), "Browser");
  assert.equal(sessionDeviceLabel(null), "Unknown device");
  assert.equal(sessionDeviceLabel("   "), "Unknown device");
});

test("the current device is labelled as this device, others as plain sign out", () => {
  const base = { id: "s1", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-31T00:00:00.000Z", userAgent: null };
  assert.equal(sessionActionLabel({ ...base, current: true }), "Sign out this device");
  assert.equal(sessionActionLabel({ ...base, current: false }), "Sign out");
});
