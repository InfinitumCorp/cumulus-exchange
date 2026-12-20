import assert from "node:assert/strict";
import test from "node:test";
import { hostAllowed, isPrivateIp, normalizeHost, parseAllowHosts } from "../mil/net.mjs";

test("normalizeHost strips IPv6 brackets as URL.hostname reports them", () => {
  assert.equal(normalizeHost("[::1]"), "::1");
  assert.equal(normalizeHost("Example.COM."), "example.com");
  assert.equal(normalizeHost(null), "");
});

test("bracketed IPv6 loopback and ULA hosts are inside the enclave", () => {
  for (const url of ["http://[::1]:8080/", "http://[fd00::1]/"]) {
    const host = new URL(url).hostname;
    assert.equal(isPrivateIp(host), true, host);
    assert.equal(hostAllowed(host), true, host);
  }
});

test("public, unspecified and denied hosts are refused", () => {
  assert.equal(hostAllowed("0.0.0.0"), false);
  assert.equal(hostAllowed("8.8.8.8"), false);
  assert.equal(hostAllowed("172.32.0.1"), false);
  assert.equal(hostAllowed("evil.supabase.co", { sovereignDomain: "supabase.co" }), false);
  assert.equal(hostAllowed("api.enclave.mil", { sovereignDomain: "enclave.mil" }), true);
  assert.equal(hostAllowed("db", { extra: ["db"] }), true);
});

test("parseAllowHosts accepts single labels only", () => {
  assert.deepEqual(parseAllowHosts("db, Minio"), ["db", "minio"]);
  assert.deepEqual(parseAllowHosts(""), []);
  assert.throws(() => parseAllowHosts("example.com"));
  assert.throws(() => parseAllowHosts("-bad"));
});
