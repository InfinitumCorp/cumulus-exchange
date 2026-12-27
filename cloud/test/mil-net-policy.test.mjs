import assert from "node:assert/strict";
import { test } from "node:test";
import { classificationRank, REGIONS } from "../mil/regions.mjs";
import { hostAllowed, isDeniedHost, isPrivateIp, normalizeHost, parseAllowHosts } from "../mil/net.mjs";

test("normalizeHost trims, lowercases and drops one trailing dot", () => {
  assert.equal(normalizeHost("  Foo.Example.  "), "foo.example");
  assert.equal(normalizeHost(null), "");
});

test("isPrivateIp covers RFC1918 boundaries, loopback, link-local and rejects malformed", () => {
  for (const ip of ["10.1.2.3", "127.0.0.1", "192.168.0.1", "172.16.0.1", "172.31.255.255", "169.254.1.1", "::1", "fd12::1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["172.15.0.1", "172.32.0.1", "8.8.8.8", "300.1.1.1", "10.0.0", "example.com"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("isDeniedHost matches suffixes on label boundaries, case-insensitively, and denies empty", () => {
  assert.equal(isDeniedHost(""), true);
  assert.equal(isDeniedHost("API.GitHub.com."), true);
  assert.equal(isDeniedHost("github.com"), true);
  assert.equal(isDeniedHost("notgithub.com"), false);
});

test("hostAllowed: denylist beats sovereign domain, 0.0.0.0 refused, extras are exact", () => {
  const policy = { sovereignDomain: "enclave.example", extra: ["db"] };
  assert.equal(hostAllowed("localhost", policy), true);
  assert.equal(hostAllowed("10.0.0.5", policy), true);
  assert.equal(hostAllowed("api.enclave.example", policy), true);
  assert.equal(hostAllowed("db", policy), true);
  assert.equal(hostAllowed("db2", policy), false);
  assert.equal(hostAllowed("evilenclave.example", policy), false);
  assert.equal(hostAllowed("0.0.0.0", policy), false);
  assert.equal(hostAllowed("s3.amazonaws.com", policy), false);
  assert.equal(hostAllowed("x.github.com", { sovereignDomain: "github.com" }), false);
  assert.equal(hostAllowed("8.8.8.8"), false);
});

test("parseAllowHosts accepts single labels and refuses dotted or malformed names", () => {
  assert.deepEqual(parseAllowHosts(undefined), []);
  assert.deepEqual(parseAllowHosts(" "), []);
  assert.deepEqual(parseAllowHosts("DB, minio,,"), ["db", "minio"]);
  for (const bad of ["a.b", "-a", "a-", "a_b", "x".repeat(64)]) {
    assert.throws(() => parseAllowHosts(bad), /single-label/, bad);
  }
});

test("classificationRank orders classifications and rejects unknown; isolated region has no edge", () => {
  assert.ok(classificationRank("unclassified") < classificationRank("cui"));
  assert.ok(classificationRank("cui") < classificationRank("restricted"));
  assert.throws(() => classificationRank("secret"), /Unknown classification/);
  assert.equal(REGIONS["gov-isolated"].edge, false);
});
