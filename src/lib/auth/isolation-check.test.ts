import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isBlockedCrossSiteRequest } from "./isolation-check.ts";

const req = (headers: Record<string, string>, method = "GET") => new Request("https://app.test/x", { method, headers });

describe("isBlockedCrossSiteRequest", () => {
  it("allows non-browser, same-origin and direct loads", () => {
    assert.equal(isBlockedCrossSiteRequest(req({})), false);
    assert.equal(isBlockedCrossSiteRequest(req({ "sec-fetch-site": "same-origin" }, "POST")), false);
    assert.equal(isBlockedCrossSiteRequest(req({ "sec-fetch-site": "none" })), false);
  });
  it("blocks scripted cross-site and same-site requests", () => {
    assert.equal(isBlockedCrossSiteRequest(req({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })), true);
    assert.equal(isBlockedCrossSiteRequest(req({ "sec-fetch-site": "same-site" }, "POST")), true);
  });
  it("allows cross-site top-level GET navigation only", () => {
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    assert.equal(isBlockedCrossSiteRequest(req(nav)), false);
    assert.equal(isBlockedCrossSiteRequest(req(nav, "POST")), true);
    assert.equal(isBlockedCrossSiteRequest(req({ ...nav, "sec-fetch-dest": "object" })), true);
    assert.equal(isBlockedCrossSiteRequest(req({ ...nav, "sec-fetch-dest": "embed" })), true);
    assert.equal(isBlockedCrossSiteRequest(req({ ...nav, "sec-fetch-dest": "document" })), false);
  });
});
