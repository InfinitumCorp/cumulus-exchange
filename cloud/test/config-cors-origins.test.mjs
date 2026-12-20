import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";

test("CUMULUS_CORS_ORIGINS tolerates blank entries and falls back when all blank", () => {
  const trimmed = loadConfig({ CUMULUS_CORS_ORIGINS: "https://a.example.com, ,https://b.example.com," });
  assert.deepEqual(trimmed.corsOrigins, ["https://a.example.com", "https://b.example.com"]);
  assert.equal(loadConfig({ CUMULUS_CORS_ORIGINS: " , " }).corsOrigins.length, 4);
});

test("CUMULUS_CORS_ORIGINS still rejects wildcards and paths", () => {
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://*.example.com" }));
  assert.throws(() => loadConfig({ CUMULUS_CORS_ORIGINS: "https://a.example.com/x" }));
});

test("whitespace-only host and issuer env values count as unset", () => {
  const cfg = loadConfig({ CUMULUS_ROOT_DOMAIN: "  ", CUMULUS_ID_HOST: " ", CID_ISSUER: "  ", CUMULUS_PUBLIC_BASE_URL: " " });
  assert.equal(cfg.rootDomain, "cumuluscloud.app");
  assert.equal(cfg.idHost, "id.cumuluscloud.app");
  assert.equal(cfg.cidIssuer, "https://id.cumuluscloud.app/realms/cumulus");
  assert.equal(cfg.publicBaseUrl, "https://drive.cumuluscloud.app");
});

test("duplicate CORS origins and CID audiences are collapsed", () => {
  const cfg = loadConfig({
    CUMULUS_CORS_ORIGINS: "https://a.example.com,https://a.example.com/,https://b.example.com",
    CID_AUDIENCES: "x, y,x",
  });
  assert.deepEqual(cfg.corsOrigins, ["https://a.example.com", "https://b.example.com"]);
  assert.deepEqual(cfg.cidAudiences, ["x", "y"]);
});

test("CUMULUS_PUBLIC_BASE_URL must be an http(s) URL", () => {
  assert.throws(() => loadConfig({ CUMULUS_PUBLIC_BASE_URL: "drive.example.com" }), /not a URL/);
  assert.throws(() => loadConfig({ CUMULUS_PUBLIC_BASE_URL: "ftp://drive.example.com" }), /http or https/);
  assert.equal(loadConfig({ CUMULUS_PUBLIC_BASE_URL: "https://drive.example.com/" }).publicBaseUrl, "https://drive.example.com");
});

test("issuer and JWKS URLs must be http(s) URLs", () => {
  assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: "id.example.com/certs" }), /CUMULUS_KEYCLOAK_JWKS_URL is not a URL/);
  assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_ISSUER: "file:///etc/passwd" }), /CUMULUS_KEYCLOAK_ISSUER must be http or https/);
  assert.throws(() => loadConfig({ CID_ISSUER: "nonsense" }), /CID_ISSUER is not a URL/);
});

test("base URL and issuers reject credentials, query strings and fragments", () => {
  for (const key of ["CUMULUS_PUBLIC_BASE_URL", "CUMULUS_KEYCLOAK_ISSUER", "CID_ISSUER"]) {
    for (const bad of ["https://u:p@h.example.com", "https://h.example.com/x?a=1", "https://h.example.com/#f"]) {
      assert.throws(() => loadConfig({ [key]: bad }), new RegExp(key), `${key}=${bad}`);
    }
  }
  assert.equal(loadConfig({ CUMULUS_PUBLIC_BASE_URL: "https://h.example.com/base/" }).publicBaseUrl, "https://h.example.com/base");
});

test("loadConfig rejects an empty query or fragment marker in base URL and issuers", () => {
  for (const key of ["CUMULUS_PUBLIC_BASE_URL", "CUMULUS_KEYCLOAK_ISSUER", "CID_ISSUER"]) {
    for (const suffix of ["?", "#"]) {
      assert.throws(() => loadConfig({ [key]: `https://example.com/x${suffix}` }), /must not contain/);
    }
  }
});

test("JWKS URL rejects credentials and fragments but allows a query", () => {
  for (const bad of ["https://u:p@id.example.com/certs", "https://id.example.com/certs#k", "https://id.example.com/certs#"]) {
    assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: bad }), /CUMULUS_KEYCLOAK_JWKS_URL must not contain/);
  }
  assert.equal(loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: "https://id.example.com/certs?x=1" }).jwksUrl, "https://id.example.com/certs?x=1");
});

test("URLs must be written as http(s)://host, not a parser-repaired variant", () => {
  for (const bad of ["https:drive.example.com", "https:///drive.example.com", "https://drive.example.com\\files"]) {
    assert.throws(() => loadConfig({ CUMULUS_PUBLIC_BASE_URL: bad }), /must be written as http\(s\):\/\/host/);
    assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_ISSUER: bad }), /must be written as http\(s\):\/\/host/);
    assert.throws(() => loadConfig({ CUMULUS_KEYCLOAK_JWKS_URL: bad }), /must be written as http\(s\):\/\/host/);
  }
  assert.equal(loadConfig({ CUMULUS_PUBLIC_BASE_URL: "HTTPS://drive.example.com/" }).publicBaseUrl, "HTTPS://drive.example.com");
});

test("URL validation errors never echo credentials embedded in the value", () => {
  for (const [key, value] of [
    ["CUMULUS_PUBLIC_BASE_URL", "https://user:hunter2secret@drive.example.com"],
    ["CUMULUS_KEYCLOAK_JWKS_URL", "https://user:hunter2secret@id.example.com/certs"],
  ]) {
    assert.throws(
      () => loadConfig({ [key]: value }),
      (error) => /credentials/.test(error.message) && !error.message.includes("hunter2secret") && error.message.includes("***@"),
    );
  }
});

test("CORS origin errors never echo credentials embedded in the value", () => {
  assert.throws(
    () => loadConfig({ CUMULUS_CORS_ORIGINS: "https://user:hunter2secret@app.example.com" }),
    (error) => !error.message.includes("hunter2secret") && error.message.includes("***@"),
  );
});
