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
});
