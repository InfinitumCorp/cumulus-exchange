import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyCallToolError } from "./errors.ts";
import type { CallToolResult } from "./types.ts";

const fail = (r: Partial<CallToolResult>): CallToolResult => ({ ok: false, data: null, ...r });

describe("classifyCallToolError", () => {
  it("returns null for a successful result", () => {
    assert.equal(classifyCallToolError({ ok: true, data: 1 }), null);
  });

  it("classifies pending and login-required results before message rules", () => {
    assert.equal(classifyCallToolError(fail({ pending: true, errorMessage: "access_denied" }))?.kind, "pending");
    assert.equal(classifyCallToolError(fail({ loginRequired: true, errorMessage: "access_denied" }))?.kind, "login");
  });

  it("treats a missing connector token as a generic error with its own message", () => {
    const s = classifyCallToolError(fail({ errorMessage: "MISSING_CONNECTOR_TOKEN" }));
    assert.equal(s?.kind, "error");
    assert.match(s!.message, /Open this app from Grok/);
  });

  it("matches message rules case-insensitively and keeps the raw detail", () => {
    const cases: Array<[string, string]> = [
      ["Not_Connected", "not_connected"],
      ["FAILED_PRECONDITION: x", "not_connected"],
      ["scope_denied", "scope_denied"],
      ["ACCESS_DENIED", "access_denied"],
    ];
    for (const [msg, kind] of cases) {
      const s = classifyCallToolError(fail({ errorMessage: msg }));
      assert.equal(s?.kind, kind);
      assert.equal(s?.detail, msg);
    }
  });

  it("falls back to the raw message, or a default when there is none", () => {
    assert.equal(classifyCallToolError(fail({ errorMessage: "boom" }))?.message, "boom");
    const s = classifyCallToolError(fail({ errorMessage: "" }));
    assert.equal(s?.message, "Something went wrong. Try again.");
    assert.equal(s?.detail, undefined);
  });
});
