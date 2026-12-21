import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { isConnectorPending, isLoginRequired, redirectToLoginIfRequired } from "./login.ts";

const g = globalThis as Record<string, unknown>;
const original = g.window;
afterEach(() => {
  if (original === undefined) delete g.window;
  else g.window = original;
});

function fakeWindow(opts: { framed?: boolean; opened?: boolean } = {}) {
  const calls = { assigned: [] as string[], opened: [] as string[], opener: "unset" as unknown };
  const self = {};
  const win = {
    open: (url: string) => {
      calls.opened.push(url);
      if (!opts.opened) return null;
      const popup: { opener: unknown } = { opener: {} };
      calls.opener = popup;
      return popup;
    },
    location: { assign: (url: string) => calls.assigned.push(url) },
  } as Record<string, unknown>;
  win.self = self;
  win.top = opts.framed ? {} : self;
  g.window = win;
  return calls;
}

const login = (loginUrl?: string) => ({ ok: false, data: null, loginRequired: true, loginUrl });

describe("login predicates", () => {
  it("only flag failed results", () => {
    assert.equal(isLoginRequired(login("https://x.test")), true);
    assert.equal(isLoginRequired({ ok: true, data: null, loginRequired: true }), false);
    assert.equal(isConnectorPending({ ok: false, data: null, pending: true }), true);
    assert.equal(isConnectorPending({ ok: true, data: null, pending: true }), false);
  });
});

describe("redirectToLoginIfRequired", () => {
  it("does nothing when login is not required or no url is given", () => {
    const calls = fakeWindow();
    assert.equal(redirectToLoginIfRequired({ ok: true, data: null }), false);
    assert.equal(redirectToLoginIfRequired(login()), false);
    assert.deepEqual(calls.assigned, []);
  });

  it("refuses non-https and unparsable urls", () => {
    const calls = fakeWindow();
    for (const url of ["javascript:alert(1)", "data:text/html,x", "http://x.test", "/relative"]) {
      assert.equal(redirectToLoginIfRequired(login(url)), false, url);
    }
    assert.deepEqual(calls.assigned, []);
    assert.deepEqual(calls.opened, []);
  });

  it("returns false without a window", () => {
    delete g.window;
    assert.equal(redirectToLoginIfRequired(login("https://x.test/login")), false);
  });

  it("navigates the page when not framed", () => {
    const calls = fakeWindow();
    assert.equal(redirectToLoginIfRequired(login("https://x.test/login")), true);
    assert.deepEqual(calls.assigned, ["https://x.test/login"]);
    assert.deepEqual(calls.opened, []);
  });

  it("opens a popup with a cleared opener when framed", () => {
    const calls = fakeWindow({ framed: true, opened: true });
    assert.equal(redirectToLoginIfRequired(login("https://x.test/login")), true);
    assert.deepEqual(calls.opened, ["https://x.test/login"]);
    assert.equal((calls.opener as { opener: unknown }).opener, null);
    assert.deepEqual(calls.assigned, []);
  });

  it("falls back to navigation when the popup is blocked", () => {
    const calls = fakeWindow({ framed: true, opened: false });
    assert.equal(redirectToLoginIfRequired(login("https://x.test/login")), true);
    assert.deepEqual(calls.assigned, ["https://x.test/login"]);
  });
});
