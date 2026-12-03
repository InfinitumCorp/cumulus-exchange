import assert from "node:assert/strict";
import { test } from "node:test";
import { isSameSiteRequestAllowed } from "./isolation-policy.ts";

function headers(map: Record<string, string>) {
  const h = new Headers(map);
  return h as { get(name: string): string | null };
}

test("requests with no Sec-Fetch-Site (SSR, server-to-server) are allowed", () => {
  assert.equal(isSameSiteRequestAllowed("POST", headers({})), true);
});

test("same-origin and direct (none) requests are allowed for any method", () => {
  assert.equal(isSameSiteRequestAllowed("POST", headers({ "sec-fetch-site": "same-origin" })), true);
  assert.equal(isSameSiteRequestAllowed("POST", headers({ "sec-fetch-site": "none" })), true);
});

test("a scripted same-site or cross-site request is refused", () => {
  for (const site of ["same-site", "cross-site"]) {
    assert.equal(
      isSameSiteRequestAllowed("POST", headers({ "sec-fetch-site": site, "sec-fetch-mode": "cors" })),
      false,
      site,
    );
    assert.equal(
      isSameSiteRequestAllowed("GET", headers({ "sec-fetch-site": site, "sec-fetch-mode": "cors" })),
      false,
      site,
    );
  }
});

test("a top-level GET navigation is allowed even when cross-site (OAuth callback)", () => {
  assert.equal(
    isSameSiteRequestAllowed(
      "GET",
      headers({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }),
    ),
    true,
  );
});

test("a navigation that is not a GET is refused", () => {
  assert.equal(
    isSameSiteRequestAllowed(
      "POST",
      headers({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }),
    ),
    false,
  );
});

test("a navigate-mode GET into an object or embed is refused", () => {
  for (const dest of ["object", "embed"]) {
    assert.equal(
      isSameSiteRequestAllowed(
        "GET",
        headers({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": dest }),
      ),
      false,
      dest,
    );
  }
});

test("a GET without navigate mode (scripted fetch) is refused", () => {
  assert.equal(
    isSameSiteRequestAllowed("GET", headers({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })),
    false,
  );
});
