// @ts-check

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildIndex, lookupCategories, lookupCountry, normalizeDomain, parseIp } from "./match.mjs";
import { encodeGeoIpList, encodeGeoSiteList } from "./protobuf.mjs";

const emptySite = encodeGeoSiteList([]);
const emptyIp = encodeGeoIpList([]);

/** @param {Uint8Array | null} bytes */
const list = (bytes) => (bytes ? [...bytes] : null);

test("parseIp accepts IPv4 and rejects malformed dotted quads", () => {
  assert.deepEqual(list(parseIp("1.2.3.4")), [1, 2, 3, 4]);
  assert.deepEqual(list(parseIp("  255.0.010.1  ")), [255, 0, 10, 1]);
  for (const bad of ["", "1.2.3", "1.2.3.4.5", "1..3.4", "256.1.1.1", "1.2.3.-4", "1.2.3.4a", "1.2.3.1000"]) {
    assert.equal(parseIp(bad), null, bad);
  }
});

test("parseIp handles IPv6 compression, brackets, zones and v4-mapped addresses", () => {
  assert.deepEqual(list(parseIp("::")), Array(16).fill(0));
  const loopback = Array(16).fill(0);
  loopback[15] = 1;
  assert.deepEqual(list(parseIp("::1")), loopback);
  assert.deepEqual(list(parseIp("[::1]")), loopback);
  assert.deepEqual(list(parseIp("[::1]:8080")), loopback);
  const linkLocal = parseIp("FE80::1%eth0");
  assert.ok(linkLocal);
  assert.equal(linkLocal.length, 16);
  assert.deepEqual([linkLocal[0], linkLocal[1], linkLocal[15]], [0xfe, 0x80, 1]);
  assert.deepEqual(list(parseIp("::ffff:1.2.3.4")), [1, 2, 3, 4]);
  const full = parseIp("2001:db8:0:0:0:0:0:1");
  assert.deepEqual(list(full), list(parseIp("2001:db8::1")));
  // "::" may stand for a single zero group at either end.
  assert.equal(parseIp("1:2:3:4:5:6:7::")?.[15], 0);
  assert.equal(parseIp("::2:3:4:5:6:7:8")?.[15], 8);
  for (const bad of [":::", "1::2::3", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7", "12345::", "g::1", "1:2:3:4::5:6:7:8"]) {
    assert.equal(parseIp(bad), null, bad);
  }
});

test("lookupCountry uses longest prefix, keeps the first code for a duplicate network and drops invalid CIDRs", () => {
  const ipBytes = encodeGeoIpList([
    { code: "ANY", cidrs: [{ ip: Uint8Array.of(0, 0, 0, 0), prefix: 0 }] },
    { code: "BLOCK20", cidrs: [{ ip: Uint8Array.of(100, 64, 16, 0), prefix: 20 }] },
    { code: "DUP", cidrs: [{ ip: Uint8Array.of(100, 64, 16, 0), prefix: 20 }] },
    {
      code: "BAD",
      cidrs: [
        { ip: Uint8Array.of(7, 7, 7, 7), prefix: 33 },
        { ip: Uint8Array.of(8, 8, 8, 8, 8), prefix: 8 },
      ],
    },
    { code: "", cidrs: [{ ip: Uint8Array.of(9, 9, 9, 9), prefix: 32 }] },
  ]);
  const index = buildIndex(ipBytes, emptySite);
  assert.equal(lookupCountry(index, "100.64.31.255"), "BLOCK20");
  assert.equal(lookupCountry(index, "100.64.16.0"), "BLOCK20");
  assert.equal(lookupCountry(index, "100.64.32.0"), "ANY");
  // Invalid CIDRs and nameless entries never land in the index; /0 catches everything else.
  assert.equal(lookupCountry(index, "7.7.7.7"), "ANY");
  assert.equal(lookupCountry(index, "9.9.9.9"), "ANY");
  assert.equal(index.v4.size, 2);
  // An IPv4 default route does not leak into IPv6 lookups.
  assert.equal(lookupCountry(index, "2001:db8::1"), null);
  assert.equal(lookupCountry(index, ""), null);
});

test("reverse entries skip addresses of the other family and listed ranges", () => {
  const ipBytes = encodeGeoIpList([
    { code: "NOT-LAN", reverse: true, cidrs: [{ ip: Uint8Array.of(192, 168, 0, 0), prefix: 16 }] },
  ]);
  const index = buildIndex(ipBytes, emptySite);
  assert.equal(lookupCountry(index, "192.168.4.4"), null);
  assert.equal(lookupCountry(index, "8.8.8.8"), "NOT-LAN");
  // contains() never matches across address families, so an IPv6 address is "not listed".
  assert.equal(lookupCountry(index, "::1"), "NOT-LAN");
});

test("normalizeDomain strips ports, brackets and the root dot and rejects unsafe values", () => {
  assert.equal(normalizeDomain("  Example.COM.  "), "example.com");
  assert.equal(normalizeDomain("example.com:443"), "example.com");
  assert.equal(normalizeDomain("[2001:db8::1]:443"), "2001:db8::1");
  assert.equal(normalizeDomain("[2001:db8::1"), "");
  assert.equal(normalizeDomain("2001:db8::1"), "2001:db8::1");
  assert.equal(normalizeDomain("a/b.com"), "");
  assert.equal(normalizeDomain("a b.com"), "");
  assert.equal(normalizeDomain("."), "");
  assert.equal(normalizeDomain(""), "");
  assert.equal(normalizeDomain(`${"a".repeat(250)}.com`), "");
  assert.equal(normalizeDomain(`${"a".repeat(249)}.com`).length, 253);
});

test("lookupCategories orders full, parent-label, plain then regex matches without duplicates", () => {
  const siteBytes = encodeGeoSiteList([
    { code: "regex", domains: [{ type: 1, value: "^cdn\\." }] },
    { code: "plain", domains: [{ type: 0, value: "cdn" }] },
    {
      code: "parent",
      domains: [
        { type: 2, value: "example.com" },
        { type: 2, value: "  EXAMPLE.com " },
      ],
    },
    { code: "full", domains: [{ type: 3, value: "cdn.example.com" }] },
    { code: "parent", domains: [{ type: 3, value: "cdn.example.com" }] },
    {
      code: "skipped",
      domains: [
        { type: 1, value: "([unclosed" },
        { type: 1, value: `${"a".repeat(1025)}` },
        { type: 2, value: "   " },
      ],
    },
    { code: "", domains: [{ type: 2, value: "example.com" }] },
  ]);
  const index = buildIndex(emptyIp, siteBytes);
  assert.deepEqual(index.domain.get("example.com"), ["parent"]);
  assert.equal(index.regex.length, 1);
  assert.deepEqual(lookupCategories(index, "CDN.Example.com:8443"), ["full", "parent", "plain", "regex"]);
  assert.deepEqual(lookupCategories(index, "www.example.com"), ["parent"]);
  assert.deepEqual(lookupCategories(index, "com"), []);
  // IPv6 literals and rejected hosts never match domain rules.
  assert.deepEqual(lookupCategories(index, "[::1]"), []);
  assert.deepEqual(lookupCategories(index, "cdn.example.com/path"), []);
});
