import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTrustedOrigins, CANONICAL_ORIGIN, PROPOSED_HOSTS, SERVING_ORIGINS } from "./origins.ts";

const local = ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"];

test("canonical origin is exact and localhost stays allowed", () => {
  const origins = buildTrustedOrigins({
    previewHosts: ["*.grok-sandbox.com"],
    localOrigins: local,
  });
  assert.equal(origins.includes(CANONICAL_ORIGIN), true);
  assert.equal(origins.includes("https://drive.cumuluscloud.app"), true);
  assert.equal(origins.includes("https://exchange.cumuluscloud.app"), true);
  assert.equal(origins.includes("http://localhost:8080"), true);
  assert.equal(origins.some((origin) => origin.includes("*.cumuluscloud.app")), false);
  for (const host of Object.values(PROPOSED_HOSTS)) {
    assert.equal(origins.some((origin) => origin.includes(host)), false);
  }
});

test("an explicit public URL does not add proposed subdomains", () => {
  const origins = buildTrustedOrigins({
    explicitBaseURL: CANONICAL_ORIGIN,
    previewHosts: ["*.grok-sandbox.com"],
    localOrigins: local,
  });
  assert.deepEqual(origins, [...SERVING_ORIGINS, ...local]);
});

test("the Drive host is trusted and the cloud host is still refused", () => {
  const origins = buildTrustedOrigins({
    explicitBaseURL: "https://drive.cumuluscloud.app",
    previewHosts: [],
    localOrigins: local,
  });
  assert.equal(origins.includes("https://drive.cumuluscloud.app"), true);
  assert.throws(
    () =>
      buildTrustedOrigins({
        explicitBaseURL: "https://cloud.cumuluscloud.app",
        previewHosts: [],
        localOrigins: local,
      }),
    /refusing proposed host cloud\.cumuluscloud\.app/,
  );
});

test("proposed hosts are matched exactly, not as substrings", () => {
  const local = ["http://localhost:8080"];
  const origins = buildTrustedOrigins({ explicitBaseURL: "https://bid.cumuluscloud.app", previewHosts: [], localOrigins: local });
  assert.equal(origins.includes("https://bid.cumuluscloud.app"), true);
  assert.throws(
    () => buildTrustedOrigins({ explicitBaseURL: "https://ID.cumuluscloud.app.", previewHosts: [], localOrigins: local }),
    /refusing proposed host id\.cumuluscloud\.app/,
  );
});

test("a wildcard cumuluscloud.app origin is refused, wherever it comes from", () => {
  const base = { previewHosts: [], localOrigins: [] as string[] };
  assert.throws(() => buildTrustedOrigins({ ...base, explicitBaseURL: "https://*.cumuluscloud.app" }), /wildcard/);
  assert.throws(() => buildTrustedOrigins({ ...base, localOrigins: ["https://*.cumuluscloud.app"] }), /wildcard/);
  assert.doesNotThrow(() => buildTrustedOrigins({ explicitBaseURL: "https://app.example", previewHosts: [], localOrigins: [] }));
});

test("a proposed host is refused with a port, path or upper case, and not for a longer name", () => {
  const refuse = (origin: string) =>
    assert.throws(() => buildTrustedOrigins({ explicitBaseURL: origin, previewHosts: [], localOrigins: [] }), /refusing proposed host/, origin);
  refuse("https://mail.cumuluscloud.app:8443");
  refuse("https://MAIL.cumuluscloud.app/path");
  refuse("http://cloud.cumuluscloud.app?x=1");
  assert.doesNotThrow(() => buildTrustedOrigins({ explicitBaseURL: "https://mail.cumuluscloud.app.example", previewHosts: [], localOrigins: [] }));
});

test("origins are trimmed, de-duplicated and blanks dropped; preview hosts expand to three forms", () => {
  const origins = buildTrustedOrigins({
    previewHosts: ["*.grok-sandbox.com"],
    localOrigins: ["  http://localhost:8080 ", "http://localhost:8080", "  ", CANONICAL_ORIGIN],
  });
  assert.equal(origins.filter((o) => o === "http://localhost:8080").length, 1);
  assert.equal(origins.filter((o) => o === CANONICAL_ORIGIN).length, 1);
  assert.equal(origins.includes(""), false);
  for (const form of ["*.grok-sandbox.com", "https://*.grok-sandbox.com", "http://*.grok-sandbox.com"]) {
    assert.equal(origins.includes(form), true, form);
  }
  // An explicit base URL replaces the preview wildcards.
  const explicit = buildTrustedOrigins({ explicitBaseURL: "https://app.example", previewHosts: ["*.grok-sandbox.com"], localOrigins: [] });
  assert.equal(explicit.some((o) => o.includes("grok-sandbox")), false);
  assert.equal(explicit[0], "https://app.example");
});
