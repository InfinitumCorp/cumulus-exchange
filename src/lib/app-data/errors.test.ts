import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyCallToolError } from "./errors.ts";

const fail = (extra: Record<string, unknown> = {}) => ({ ok: false, data: null, ...extra });

describe("classifyCallToolError", () => {
  it("returns null for a successful result", () => {
    assert.equal(classifyCallToolError({ ok: true, data: 1 }), null);
  });

  it("classifies pending before anything else", () => {
    const s = classifyCallToolError(fail({ pending: true, loginRequired: true, errorMessage: "not_connected" }));
    assert.equal(s?.kind, "pending");
  });

  it("treats a missing connector token as a plain error with guidance", () => {
    const s = classifyCallToolError(fail({ errorMessage: "MISSING_CONNECTOR_TOKEN" }));
    assert.equal(s?.kind, "error");
    assert.match(s!.message, /Open this app from Grok/);
  });

  it("classifies login-required", () => {
    assert.equal(classifyCallToolError(fail({ loginRequired: true }))?.kind, "login");
  });

  it("matches message rules case-insensitively", () => {
    assert.equal(classifyCallToolError(fail({ errorMessage: "Not_Connected" }))?.kind, "not_connected");
    assert.equal(classifyCallToolError(fail({ errorMessage: "FAILED_PRECONDITION: x" }))?.kind, "not_connected");
    assert.equal(classifyCallToolError(fail({ errorMessage: "scope_denied" }))?.kind, "scope_denied");
    assert.equal(classifyCallToolError(fail({ errorMessage: "ACCESS_DENIED" }))?.kind, "access_denied");
  });

  it("falls back to the raw message, or a generic one when empty", () => {
    const a = classifyCallToolError(fail({ errorMessage: "boom" }));
    assert.deepEqual(a, { kind: "error", message: "boom", detail: "boom" });
    const b = classifyCallToolError(fail({ errorMessage: "" }));
    assert.deepEqual(b, { kind: "error", message: "Something went wrong. Try again.", detail: undefined });
  });
});
