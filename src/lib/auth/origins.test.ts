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

test("a wildcard cumuluscloud.app origin is refused, even as a preview host", () => {
  assert.throws(
    () =>
      buildTrustedOrigins({
        previewHosts: ["*.cumuluscloud.app"],
        localOrigins: local,
      }),
    /refusing a wildcard cumuluscloud\.app origin/,
  );
  assert.throws(
    () =>
      buildTrustedOrigins({
        explicitBaseURL: "https://*.cumuluscloud.app",
        previewHosts: [],
        localOrigins: local,
      }),
    /refusing a wildcard cumuluscloud\.app origin/,
  );
});

test("a proposed host given as a local origin is refused, not silently trusted", () => {
  for (const host of Object.values(PROPOSED_HOSTS)) {
    assert.throws(
      () =>
        buildTrustedOrigins({
          previewHosts: [],
          localOrigins: [`https://${host}`],
        }),
      new RegExp(`refusing proposed host ${host.replace(/\./g, "\\.")}`),
    );
  }
});
