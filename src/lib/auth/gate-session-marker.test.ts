import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GATE_SESSION_MARKER_COOKIE,
  hasGateSessionMarker,
} from "./gate-session-marker.ts";

// `hasGateSessionMarker` reads `document.cookie` in the browser. Node has no
// `document`, so each case installs a stub and restores the global afterwards.
function withCookie<T>(cookie: string | undefined, fn: () => T): T {
  const g = globalThis as { document?: unknown };
  const had = Object.prototype.hasOwnProperty.call(g, "document");
  const previous = g.document;
  g.document = cookie === undefined ? undefined : { cookie };
  try {
    return fn();
  } finally {
    if (had) g.document = previous;
    else delete g.document;
  }
}

test("the marker cookie keeps the __Host- prefix and its name", () => {
  assert.equal(GATE_SESSION_MARKER_COOKIE, "__Host-grok_gate_session");
  assert.ok(GATE_SESSION_MARKER_COOKIE.startsWith("__Host-"));
});

test("reports false when there is no document (server render)", () => {
  assert.equal(withCookie(undefined, () => hasGateSessionMarker()), false);
});

test("finds the marker when it is the only cookie", () => {
  assert.equal(
    withCookie(`${GATE_SESSION_MARKER_COOKIE}=abc`, () => hasGateSessionMarker()),
    true,
  );
});

test("finds the marker among other cookies, ignoring spacing", () => {
  const cookie = `theme=dark;   ${GATE_SESSION_MARKER_COOKIE}=abc ; other=1`;
  assert.equal(withCookie(cookie, () => hasGateSessionMarker()), true);
});

test("an empty marker value still counts as present", () => {
  assert.equal(
    withCookie(`${GATE_SESSION_MARKER_COOKIE}=`, () => hasGateSessionMarker()),
    true,
  );
});

test("look-alike cookie names do not count", () => {
  const lookAlikes = [
    `${GATE_SESSION_MARKER_COOKIE}_old=1`,
    `x${GATE_SESSION_MARKER_COOKIE}=1`,
    `grok_gate_session=1`,
    `__Host-grok_gate_session-2=1`,
  ];
  for (const cookie of lookAlikes) {
    assert.equal(withCookie(cookie, () => hasGateSessionMarker()), false, cookie);
  }
});

test("an empty cookie string reports false", () => {
  assert.equal(withCookie("", () => hasGateSessionMarker()), false);
});
