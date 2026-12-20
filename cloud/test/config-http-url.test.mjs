import assert from "node:assert/strict";
import { test } from "node:test";
import { assertHttpUrl, loadConfig } from "../src/config.mjs";

test("assertHttpUrl accepts http(s) URLs with a path or query and returns the input", () => {
  assert.equal(assertHttpUrl("https://s3.example.com", "S3"), "https://s3.example.com");
  assert.equal(assertHttpUrl("http://localhost:9000/base?x=1", "S3"), "http://localhost:9000/base?x=1");
});

test("assertHttpUrl rejects non-http schemes, malformed spellings and fragments with the label", () => {
  for (const bad of ["ftp://h.example.com", "not a url", "https:h.example.com", "https://h.example.com\\x", "https://h.example.com/#"]) {
    assert.throws(() => assertHttpUrl(bad, "S3_ENDPOINT"), /S3_ENDPOINT/, bad);
  }
});

test("assertHttpUrl never echoes embedded credentials in its error", () => {
  assert.throws(
    () => assertHttpUrl("https://admin:hunter2secret@h.example.com/x", "S3_ENDPOINT"),
    (error) => /credentials/.test(error.message) && !error.message.includes("hunter2secret") && error.message.includes("***@"),
  );
  assert.throws(
    () => assertHttpUrl("ftp://admin:hunter2secret@h.example.com", "S3_ENDPOINT"),
    (error) => !error.message.includes("hunter2secret") && error.message.includes("***@"),
  );
});

test("loadConfig rejects issuer and public base URLs carrying a query, and redacts credentials", () => {
  assert.throws(() => loadConfig({ CUMULUS_PUBLIC_BASE_URL: "https://drive.example.com/?a=1" }), /CUMULUS_PUBLIC_BASE_URL/);
  assert.throws(
    () => loadConfig({ CID_ISSUER: "https://u:hunter2secret@id.example.com/realms/x" }),
    (error) => /CID_ISSUER/.test(error.message) && !error.message.includes("hunter2secret"),
  );
  assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: "https://id.example.com/certs#frag" }), /CUMULUS_KEYCLOAK_JWKS_URL/);
});

test("loadConfig allows a query on the JWKS URL and strips trailing slashes from base URLs", () => {
  const config = loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: "https://id.example.com/certs?kid=1", CUMULUS_PUBLIC_BASE_URL: "https://drive.example.com//" });
  assert.equal(config.jwksUrl, "https://id.example.com/certs?kid=1");
  assert.equal(config.publicBaseUrl, "https://drive.example.com");
});
