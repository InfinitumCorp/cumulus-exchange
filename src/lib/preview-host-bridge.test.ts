import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PREVIEW_BRIDGE_CHANNEL,
  PREVIEW_BRIDGE_VERSION,
  collectRoutePathsFromTree,
  installPreviewHostBridge,
  isSafeBridgePath,
  resolveCurrentEmbedderOrigin,
} from "./preview-host-bridge.ts";
import { CONNECTOR_TOKEN_READY_EVENT } from "./app-data/types.ts";

const ROOT = "__grokPreviewBridgeRoot";

type Posted = { message: Record<string, unknown>; origin: string };

/** Minimal browser stand-in: an EventTarget window with history, location and a parent. */
function fakeBrowser(opts: { framed?: boolean; referrer?: string; hostname?: string; historyLength?: number } = {}) {
  const posted: Posted[] = [];
  const parent = { postMessage: (message: Record<string, unknown>, origin: string) => posted.push({ message, origin }) };
  const target = new EventTarget();
  const hostname = opts.hostname ?? "app.example.test";
  const loc = { pathname: "/", search: "", hash: "", hostname, origin: `https://${hostname}`, href: `https://${hostname}/`, ancestorOrigins: { length: 0 } as unknown as DOMStringList };
  const entries: { state: unknown; url: string }[] = [];
  for (let i = 0; i < (opts.historyLength ?? 1); i += 1) entries.push({ state: null, url: "/" });
  let index = entries.length - 1;
  const goCalls: number[] = [];
  const setUrl = (url: string) => {
    const u = new URL(url, loc.origin);
    loc.pathname = u.pathname;
    loc.search = u.search;
    loc.hash = u.hash;
    loc.href = u.href;
  };
  const history = {
    get length() {
      return entries.length;
    },
    get state() {
      return entries[index].state;
    },
    pushState(state: unknown, _unused: string, url?: string | URL | null) {
      entries.splice(index + 1);
      entries.push({ state, url: String(url ?? loc.href) });
      index = entries.length - 1;
      if (url != null) setUrl(String(url));
    },
    replaceState(state: unknown, _unused: string, url?: string | URL | null) {
      entries[index] = { state, url: String(url ?? loc.href) };
      if (url != null) setUrl(String(url));
    },
    go(delta: number) {
      goCalls.push(delta);
    },
  };
  const win = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    history,
    location: loc,
    parent: undefined as unknown,
  };
  win.parent = opts.framed === false ? win : parent;
  const g = globalThis as Record<string, unknown>;
  g.window = win;
  g.location = loc;
  g.document = { referrer: opts.referrer ?? "https://grok.com/project/1" };
  if (typeof g.PopStateEvent === "undefined") {
    g.PopStateEvent = class PopStateEvent extends Event {
      state: unknown;
      constructor(type: string, init?: { state?: unknown }) {
        super(type);
        this.state = init?.state;
      }
    };
  }
  const send = (data: unknown, origin = "https://grok.com", source: unknown = parent) => {
    const event = new Event("message") as Event & { data: unknown; origin: string; source: unknown };
    Object.assign(event, { data, origin, source });
    target.dispatchEvent(event);
  };
  return { win, posted, history, goCalls, send, parent };
}

const msg = (type: string, extra: Record<string, unknown> = {}) => ({ channel: PREVIEW_BRIDGE_CHANNEL, version: PREVIEW_BRIDGE_VERSION, type, ...extra });
const types = (posted: Posted[]) => posted.map((p) => p.message.type);

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.window;
  delete g.location;
  delete g.document;
});

describe("isSafeBridgePath", () => {
  it("accepts same-origin absolute paths only", () => {
    for (const ok of ["/", "/a/b?x=1#h", "/%2F%2Fevil.test"]) assert.equal(isSafeBridgePath(ok), true, ok);
    for (const bad of ["", "a", "//evil.test", "/\\evil.test", "\\\\evil.test", "https://evil.test/", "/\t/evil.test", "/\n/evil.test", "javascript:alert(1)"]) {
      assert.equal(isSafeBridgePath(bad), false, JSON.stringify(bad));
    }
  });
});

describe("collectRoutePathsFromTree", () => {
  it("walks array and object children, normalises leading slashes and dedupes", () => {
    const tree = {
      path: "",
      children: {
        a: { fullPath: "/drive", children: [{ fullPath: "/drive/$id" }, { path: "drive" }] },
        b: { fullPath: "exchange" },
        c: null,
        d: "x",
      },
    };
    assert.deepEqual(collectRoutePathsFromTree(tree).sort(), ["/", "/drive", "/drive/$id", "/exchange"]);
    assert.deepEqual(collectRoutePathsFromTree(null), []);
    assert.deepEqual(collectRoutePathsFromTree(42), []);
  });
});

describe("installPreviewHostBridge", () => {
  it("is a no-op when not framed, under SSR, or under a non-Grok parent", () => {
    assert.equal(resolveCurrentEmbedderOrigin(), null);
    assert.doesNotThrow(() => installPreviewHostBridge()());

    const top = fakeBrowser({ framed: false });
    installPreviewHostBridge()();
    assert.deepEqual(top.posted, []);

    const foreign = fakeBrowser({ referrer: "https://evil.test/" });
    installPreviewHostBridge()();
    assert.deepEqual(foreign.posted, []);
  });

  it("announces location, routes and ready to the exact embedder origin and marks the root entry", () => {
    const b = fakeBrowser();
    const dispose = installPreviewHostBridge({ getRoutePaths: () => ["/", "/drive"] });
    try {
      assert.deepEqual(types(b.posted), ["location", "routes", "ready"]);
      assert.ok(b.posted.every((p) => p.origin === "https://grok.com"));
      assert.deepEqual(b.posted[1].message.paths, ["/", "/drive"]);
      assert.equal((b.history.state as Record<string, unknown>)[ROOT], true);
    } finally {
      dispose();
    }
  });

  it("does not stamp a deep entry of an existing history stack as root", () => {
    const b = fakeBrowser({ historyLength: 3 });
    const dispose = installPreviewHostBridge();
    try {
      assert.equal((b.history.state as Record<string, unknown>)[ROOT], false);
      b.send(msg("history", { delta: -1 }));
      assert.deepEqual(b.goCalls, [-1]);
    } finally {
      dispose();
    }
  });

  it("ignores messages from the wrong source, origin, channel or version", () => {
    const b = fakeBrowser();
    const dispose = installPreviewHostBridge();
    try {
      b.posted.length = 0;
      b.send(msg("hello"), "https://evil.test");
      b.send(msg("hello"), "https://grok.com", {});
      b.send({ ...msg("hello"), channel: "other" });
      b.send({ ...msg("hello"), version: 2 });
      b.send("hello");
      b.send(null);
      assert.deepEqual(b.posted, []);
      b.send(msg("hello"));
      assert.deepEqual(types(b.posted), ["location", "routes", "ready"]);
    } finally {
      dispose();
    }
  });

  it("navigates only to safe paths and reports the new location", async () => {
    const b = fakeBrowser();
    let pops = 0;
    b.win.addEventListener("popstate", () => (pops += 1));
    const dispose = installPreviewHostBridge();
    try {
      b.posted.length = 0;
      b.send(msg("navigate", { path: "//evil.test/x" }));
      b.send(msg("navigate", { path: "/\\evil.test" }));
      b.send(msg("navigate", { path: "" }));
      await Promise.resolve();
      assert.equal(b.win.location.pathname, "/");
      assert.equal(pops, 0);

      b.send(msg("navigate", { path: "/drive?q=1#top" }));
      await Promise.resolve();
      assert.equal(b.win.location.pathname, "/drive");
      assert.equal(b.win.location.search, "?q=1");
      assert.equal(pops, 1);
      const last = b.posted.at(-1)!.message;
      assert.deepEqual([last.type, last.path, last.search, last.hash], ["location", "/drive", "?q=1", "#top"]);
      // The pushed entry is never the root, even though it copied the root state.
      assert.equal((b.history.state as Record<string, unknown>)[ROOT], false);
    } finally {
      dispose();
    }
  });

  it("hands safe paths to a custom navigate and never unsafe ones", () => {
    const b = fakeBrowser();
    const seen: string[] = [];
    const dispose = installPreviewHostBridge({ navigate: (p) => seen.push(p) });
    try {
      b.send(msg("navigate", { path: "https://evil.test/" }));
      b.send(msg("navigate", { path: "/exchange" }));
      assert.deepEqual(seen, ["/exchange"]);
    } finally {
      dispose();
    }
  });

  it("refuses Back from the root entry but allows Forward and Back after a push", () => {
    const b = fakeBrowser();
    const dispose = installPreviewHostBridge();
    try {
      b.send(msg("history", { delta: -1 }));
      b.send(msg("history", { delta: 2 }));
      assert.deepEqual(b.goCalls, []);
      b.send(msg("history", { delta: 1 }));
      assert.deepEqual(b.goCalls, [1]);
      b.win.history.pushState({ key: "x" }, "", "/next");
      b.send(msg("history", { delta: -1 }));
      assert.deepEqual(b.goCalls, [1, -1]);
    } finally {
      dispose();
    }
  });

  it("keeps the root mark through replaceState and reports SPA navigations", () => {
    const b = fakeBrowser();
    const dispose = installPreviewHostBridge();
    try {
      b.posted.length = 0;
      b.win.history.replaceState({ key: "r" }, "", "/home");
      assert.deepEqual(b.history.state, { key: "r", [ROOT]: true });
      b.win.history.replaceState(null, "", "/home2");
      assert.deepEqual(b.history.state, { [ROOT]: true });
      assert.deepEqual(types(b.posted), ["location", "location"]);
      assert.equal(b.posted.at(-1)!.message.path, "/home2");
    } finally {
      dispose();
    }
  });

  it("re-dispatches connector-token-ready and restores history on dispose", () => {
    const b = fakeBrowser();
    const originalPush = b.win.history.pushState;
    let ready = 0;
    b.win.addEventListener(CONNECTOR_TOKEN_READY_EVENT, () => (ready += 1));
    const dispose = installPreviewHostBridge();
    assert.notEqual(b.win.history.pushState, originalPush);
    b.send(msg("connector-token-ready"));
    assert.equal(ready, 1);
    dispose();
    b.posted.length = 0;
    b.send(msg("connector-token-ready"));
    b.send(msg("hello"));
    b.win.dispatchEvent(new Event("hashchange"));
    assert.equal(ready, 1);
    assert.deepEqual(b.posted, []);
    b.win.history.pushState(null, "", "/after");
    assert.deepEqual(b.posted, []);
  });
});
