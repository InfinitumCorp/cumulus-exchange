import assert from "node:assert/strict";
import test from "node:test";
import { corsHeaders, DEFAULT_CID_AUDIENCES, loadConfig } from "../src/config.mjs";

test("loadConfig rejects wildcard, single-label and malformed hostnames", () => {
  for (const bad of ["*.example.com", "localhost", "-bad.example.com", "a b.example.com", "exa_mple.com"]) {
    assert.throws(() => loadConfig({ CUMULUS_ROOT_DOMAIN: bad }), /CUMULUS_ROOT_DOMAIN must be an exact hostname/, bad);
  }
  assert.throws(() => loadConfig({ CUMULUS_DRIVE_HOST: "*.example.com" }), /CUMULUS_DRIVE_HOST/);
});

test("loadConfig normalises hostname case and whitespace", () => {
  const cfg = loadConfig({ CUMULUS_ROOT_DOMAIN: "  Example.COM " });
  assert.equal(cfg.rootDomain, "example.com");
  assert.equal(cfg.driveHost, "drive.example.com");
});

test("loadConfig rejects non-exact CORS origins", () => {
  const bad = [
    "*",
    "https://*.example.com",
    "not a url",
    "ftp://example.com",
    "https://user:pw@example.com",
    "https://example.com/path",
    "https://example.com/?q=1",
    "https://example.com/#frag",
    "",
  ];
  for (const origin of bad) {
    assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: `https://ok.example.com,${origin}` }), /CORS origin/, origin);
  }
});

test("loadConfig canonicalises CORS origins and tolerates a trailing slash", () => {
  const cfg = loadConfig({ CUMULUS_CORS_ORIGINS: "https://A.example.com/, http://localhost:3000" });
  assert.deepEqual(cfg.corsOrigins, ["https://a.example.com", "http://localhost:3000"]);
});

test("loadConfig trims trailing slashes from issuer, CID issuer and public base URL", () => {
  const cfg = loadConfig({
    CID_ISSUER: "https://id.example.com/realms/x///",
    CUMULUS_KEYCLOAK_ISSUER: "https://kc.example.com/realms/y/",
    CUMULUS_PUBLIC_BASE_URL: "https://drive.example.com//",
  });
  assert.equal(cfg.cidIssuer, "https://id.example.com/realms/x");
  assert.equal(cfg.issuer, "https://kc.example.com/realms/y");
  assert.equal(cfg.jwksUrl, "https://kc.example.com/realms/y/protocol/openid-connect/certs");
  assert.equal(cfg.publicBaseUrl, "https://drive.example.com");
});

test("CID_AUDIENCES is trimmed and empty entries dropped; default list otherwise", () => {
  assert.deepEqual(loadConfig({ CID_AUDIENCES: " a , ,b,," }).cidAudiences, ["a", "b"]);
  assert.deepEqual(loadConfig({}).cidAudiences, DEFAULT_CID_AUDIENCES);
});

test("corsHeaders returns nothing for missing or unlisted origins", () => {
  const allow = ["https://a.example.com"];
  assert.deepEqual(corsHeaders(undefined, allow), {});
  assert.deepEqual(corsHeaders("https://evil.example.com", allow), {});
  assert.equal(corsHeaders("https://a.example.com", allow)["access-control-allow-origin"], "https://a.example.com");
});
