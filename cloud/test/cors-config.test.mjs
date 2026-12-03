import assert from "node:assert/strict";
import { test } from "node:test";
import { corsHeaders, loadConfig } from "../src/config.mjs";

const ALLOW = ["https://drive.cumuluscloud.app", "https://mail.cumuluscloud.app"];

test("corsHeaders echoes only an allowlisted origin and never a wildcard", () => {
  const headers = corsHeaders("https://mail.cumuluscloud.app", ALLOW);
  assert.equal(headers["access-control-allow-origin"], "https://mail.cumuluscloud.app");
  assert.equal(headers.vary, "Origin");
  assert.equal(headers["access-control-allow-methods"], "GET, PUT, POST, DELETE, OPTIONS");
  assert.equal(headers["access-control-allow-headers"], "authorization, content-type, x-cumulus-purpose, x-cumulus-tenant");
  assert.equal(headers["access-control-max-age"], "600");
  assert.equal(JSON.stringify(headers).includes("*"), false);
});

test("corsHeaders adds nothing for a missing, unknown or look-alike origin", () => {
  assert.deepEqual(corsHeaders(undefined, ALLOW), {});
  assert.deepEqual(corsHeaders("", ALLOW), {});
  assert.deepEqual(corsHeaders("https://evil.example", ALLOW), {});
  // A prefix or suffix match is not an allowlist match.
  assert.deepEqual(corsHeaders("https://drive.cumuluscloud.app.evil.example", ALLOW), {});
  assert.deepEqual(corsHeaders("http://drive.cumuluscloud.app", ALLOW), {});
  // An empty allowlist allows nothing, even for a real origin.
  assert.deepEqual(corsHeaders("https://drive.cumuluscloud.app", []), {});
});

test("CORS origins are normalised to scheme, host and port", () => {
  const config = loadConfig({
    CUMULUS_CORS_ORIGINS: "HTTPS://Drive.Example.test/, http://localhost:3000",
  });
  assert.deepEqual(config.corsOrigins, ["https://drive.example.test", "http://localhost:3000"]);
});

test("CORS origins with a path, query, fragment or credentials are refused", () => {
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://drive.example.test/app" }), /scheme and host only/);
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://drive.example.test?x=1" }), /scheme and host only/);
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://drive.example.test#top" }), /scheme and host only/);
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://user:pw@drive.example.test" }), /scheme and host only/);
});

test("CORS origins with a non-http scheme or no URL form are refused", () => {
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "ftp://drive.example.test" }), /http or https/);
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "drive.example.test" }), /not a URL/);
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://drive.example.test, " + "  " }), /exact origins/);
});

test("hosts must be exact lowercase-able hostnames with at least one dot", () => {
  assert.equal(loadConfig({ CUMULUS_ROOT_DOMAIN: "Example.Test" }).rootDomain, "example.test");
  assert.throws(() => loadConfig({ CUMULUS_ROOT_DOMAIN: "*.example.test" }), /exact hostname/);
  assert.throws(() => loadConfig({ CUMULUS_ROOT_DOMAIN: "localhost" }), /exact hostname/);
  assert.throws(() => loadConfig({ CUMULUS_ROOT_DOMAIN: "bad_host.test" }), /exact hostname/);
  assert.throws(() => loadConfig({ CUMULUS_ID_HOST: "id example.test" }), /exact hostname/);
  assert.throws(() => loadConfig({ CUMULUS_DRIVE_HOST: "-drive.example.test" }), /exact hostname/);
});

test("trailing slashes are stripped from the issuer and public base URL", () => {
  const config = loadConfig({
    CID_ISSUER: "https://mirror.example/realms/cumulus///",
    CUMULUS_PUBLIC_BASE_URL: "https://drive.example.test/",
  });
  assert.equal(config.cidIssuer, "https://mirror.example/realms/cumulus");
  assert.equal(config.publicBaseUrl, "https://drive.example.test");
});
