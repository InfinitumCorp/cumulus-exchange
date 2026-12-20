import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { isConnectorPending, isFramed, isLoginRequired, redirectToLoginIfRequired } from "./login.ts";
import type { CallToolResult } from "./types.ts";

const g = globalThis as { window?: unknown };
const login = (loginUrl?: string) => ({ ok: false, loginRequired: true, loginUrl }) as unknown as CallToolResult;

function stubWindow(opts: { framed?: boolean; popup?: boolean | "blocked" } = {}) {
  const calls = { assigned: [] as string[], opened: [] as string[], opener: "unset" as unknown };
  const self = {};
  const popup: { opener: unknown } = { opener: "set" };
  g.window = {
    self,
    top: opts.framed ? {} : self,
    location: { assign: (u: string) => calls.assigned.push(u) },
    open: (u: string) => {
      calls.opened.push(u);
      return opts.popup === "blocked" ? null : popup;
    },
  };
  return { calls, popup };
}

afterEach(() => {
  delete g.window;
});

describe("login result predicates", () => {
  it("detects login-required and pending only on failed results", () => {
    assert.equal(isLoginRequired(login("https://x.test")), true);
    assert.equal(isLoginRequired({ ok: true } as unknown as CallToolResult), false);
    assert.equal(isConnectorPending({ ok: false, pending: true } as unknown as CallToolResult), true);
    assert.equal(isConnectorPending({ ok: false } as unknown as CallToolResult), false);
  });
});

describe("redirectToLoginIfRequired", () => {
  it("does nothing without a window, a url, or a login-required result", () => {
    assert.equal(redirectToLoginIfRequired(login("https://id.test/login")), false);
    const { calls } = stubWindow();
    assert.equal(redirectToLoginIfRequired(login()), false);
    assert.equal(redirectToLoginIfRequired({ ok: true } as unknown as CallToolResult), false);
    assert.deepEqual(calls.assigned, []);
  });

  it("refuses non-https and relative urls", () => {
    const { calls } = stubWindow();
    for (const url of ["javascript:alert(1)", "data:text/html,x", "http://id.test/login", "/login", "not a url"]) {
      assert.equal(redirectToLoginIfRequired(login(url)), false, url);
    }
    assert.deepEqual(calls.assigned, []);
  });

  it("navigates top-level when not framed", () => {
    const { calls } = stubWindow();
    assert.equal(redirectToLoginIfRequired(login("https://id.test/login")), true);
    assert.deepEqual(calls.assigned, ["https://id.test/login"]);
    assert.deepEqual(calls.opened, []);
  });

  it("opens a popup with opener cleared when framed, and falls back when blocked", () => {
    const a = stubWindow({ framed: true });
    assert.equal(isFramed(), true);
    assert.equal(redirectToLoginIfRequired(login("https://id.test/login")), true);
    assert.deepEqual(a.calls.opened, ["https://id.test/login"]);
    assert.equal(a.popup.opener, null);
    assert.deepEqual(a.calls.assigned, []);

    const b = stubWindow({ framed: true, popup: "blocked" });
    assert.equal(redirectToLoginIfRequired(login("https://id.test/login")), true);
    assert.deepEqual(b.calls.assigned, ["https://id.test/login"]);
  });

  it("treats a throwing window.top (cross-origin) as framed", () => {
    g.window = { self: {}, get top() { throw new Error("blocked"); } };
    assert.equal(isFramed(), true);
  });
});
