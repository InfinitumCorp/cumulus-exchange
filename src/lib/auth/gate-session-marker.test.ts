import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cookieHeaderHas,
  GATE_SESSION_MARKER_COOKIE,
  hasGateSessionMarker,
} from "./gate-session-marker.ts";

test("cookieHeaderHas matches the exact cookie name only", () => {
  const name = "better-auth.session_token";
  assert.equal(cookieHeaderHas(`${name}=abc`, name), true);
  assert.equal(cookieHeaderHas(`a=1;  ${name}=abc; b=2`, name), true);
  assert.equal(cookieHeaderHas(`${name}=`, name), true);
  // Prefixed variant is a different cookie.
  assert.equal(cookieHeaderHas(`__Secure-${name}=abc`, name), false);
  // Name appearing inside another cookie's value.
  assert.equal(cookieHeaderHas(`other=x${name}=abc`, name), false);
  // Longer name sharing the prefix.
  assert.equal(cookieHeaderHas(`${name}_extra=abc`, name), false);
  assert.equal(cookieHeaderHas("", name), false);
});

test("hasGateSessionMarker is false without a document and reads document.cookie", () => {
  assert.equal(hasGateSessionMarker(), false);
  const g = globalThis as { document?: { cookie: string } };
  try {
    g.document = { cookie: `x=1; ${GATE_SESSION_MARKER_COOKIE}=1` };
    assert.equal(hasGateSessionMarker(), true);
    g.document = { cookie: `x=${GATE_SESSION_MARKER_COOKIE}=1` };
    assert.equal(hasGateSessionMarker(), false);
  } finally {
    delete g.document;
  }
});
