import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isBlockedCrossSiteRequest } from "./isolation-policy.ts";

const blocked = (h: Record<string, string>, method = "POST") =>
  isBlockedCrossSiteRequest(new Headers(h), method);

describe("isBlockedCrossSiteRequest", () => {
  it("allows requests without Sec-Fetch-Site, same-origin and none", () => {
    assert.equal(blocked({}), false);
    assert.equal(blocked({ "sec-fetch-site": "same-origin" }), false);
    assert.equal(blocked({ "sec-fetch-site": "none" }), false);
  });

  it("blocks scripted cross-site and same-site requests", () => {
    assert.equal(blocked({ "sec-fetch-site": "cross-site" }), true);
    assert.equal(blocked({ "sec-fetch-site": "same-site" }), true);
    assert.equal(
      blocked({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }, "GET"),
      true,
    );
  });

  it("allows top-level GET navigations", () => {
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    assert.equal(blocked(nav, "GET"), false);
    assert.equal(blocked({ ...nav, "sec-fetch-dest": "document" }, "GET"), false);
  });

  it("blocks navigations that are not top-level GETs", () => {
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    assert.equal(blocked(nav, "POST"), true);
    assert.equal(blocked({ ...nav, "sec-fetch-dest": "object" }, "GET"), true);
    assert.equal(blocked({ ...nav, "sec-fetch-dest": "embed" }, "GET"), true);
  });

  it("fails closed on unknown Sec-Fetch-Site values and non-GET navigations such as HEAD", () => {
    assert.equal(blocked({ "sec-fetch-site": "bogus" }, "GET"), true);
    assert.equal(blocked({ "sec-fetch-site": "bogus", "sec-fetch-mode": "cors" }, "GET"), true);
    const nav = { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" };
    assert.equal(blocked(nav, "HEAD"), true);
    assert.equal(blocked(nav, "GET"), false);
  });

  it("blocks a same-site GET that is scripted (cors/no-cors mode) even without a body", () => {
    for (const mode of ["cors", "no-cors", "same-origin", "websocket"]) {
      assert.equal(blocked({ "sec-fetch-site": "same-site", "sec-fetch-mode": mode }, "GET"), true, mode);
    }
  });
});
