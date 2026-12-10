import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { acceptDisplayName, isAllowedType, magicMatches, sanitizeDisplayName } from "./magic.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe("sanitizeDisplayName", () => {
  it("never cuts an emoji in half at the length limit (the download header could not be built)", () => {
    const name = sanitizeDisplayName("a".repeat(179) + "😀.txt");
    assert.equal(name, "a".repeat(179));
    assert.doesNotThrow(() => encodeURIComponent(name));
  });

  it("keeps a whole emoji that fits", () => {
    const name = sanitizeDisplayName("a".repeat(178) + "😀.txt");
    assert.equal(name, "a".repeat(178) + "😀");
    assert.doesNotThrow(() => encodeURIComponent(name));
  });

  it("replaces lone surrogates so the name can always be encoded", () => {
    const name = sanitizeDisplayName("bad\uD800name\uDC00.txt");
    assert.equal(name, "bad�name�.txt");
    assert.doesNotThrow(() => encodeURIComponent(name));
  });

  it("drops bidi controls that disguise the extension", () => {
    assert.equal(sanitizeDisplayName("invoice‮fdp.exe"), "invoicefdp.exe");
    assert.equal(sanitizeDisplayName("a⁦b⁩c‎d‏e"), "abcde");
  });

  it("drops control characters, slashes and dot-dot", () => {
    assert.equal(sanitizeDisplayName("../../etc/pa\u0000ss\nwd"), "etcpasswd");
    assert.equal(sanitizeDisplayName("a\\b/c"), "abc");
  });

  it("falls back to 'file' when nothing is left", () => {
    assert.equal(sanitizeDisplayName(null), "file");
    assert.equal(sanitizeDisplayName("  /\\..  "), "file");
  });

  it("keeps ordinary non-ASCII names", () => {
    assert.equal(sanitizeDisplayName("  отчёт 2026.pdf "), "отчёт 2026.pdf");
  });
});

describe("acceptDisplayName", () => {
  it("passes a client-sealed label through untouched", () => {
    const sealed = "cmls1." + "A".repeat(40);
    assert.equal(acceptDisplayName(`  ${sealed}  `), sealed);
  });

  it("cleans a plain label", () => {
    assert.equal(acceptDisplayName("x‮/y"), "xy");
    assert.equal(acceptDisplayName(null), "file");
  });
});

describe("magicMatches", () => {
  it("checks binary signatures", () => {
    assert.equal(magicMatches("image/jpeg", bytes(0xff, 0xd8, 0xff, 0xe0)), true);
    assert.equal(magicMatches("image/jpeg", bytes(0x89, 0x50)), false);
    assert.equal(magicMatches("image/png", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), true);
    assert.equal(magicMatches("image/gif", text("GIF89a....")), true);
    assert.equal(magicMatches("image/webp", text("RIFF\0\0\0\0WEBPVP8 ")), true);
    assert.equal(magicMatches("application/pdf", text("%PDF-1.7")), true);
    assert.equal(magicMatches("application/pdf", text("%PDX-1.7")), false);
    assert.equal(magicMatches("video/mp4", text("\0\0\0\x18ftypisom\0\0\x02\0")), true);
    assert.equal(magicMatches("video/mp4", text("\0\0\0\x18ftyp")), false);
    assert.equal(magicMatches("video/webm", bytes(0x1a, 0x45, 0xdf, 0xa3, 0)), true);
  });

  it("checks the sealed envelope header and minimum size", () => {
    const sealed = new Uint8Array(33);
    sealed.set(text("CMLS"), 0);
    sealed[4] = 1;
    assert.equal(magicMatches("application/vnd.cumulus.sealed", sealed), true);
    assert.equal(magicMatches("application/vnd.cumulus.sealed", sealed.slice(0, 32)), false);
    sealed[4] = 2;
    assert.equal(magicMatches("application/vnd.cumulus.sealed", sealed), false);
  });

  it("accepts UTF-8 text and refuses binary, NULs and markup", () => {
    assert.equal(magicMatches("text/plain", text("привет")), true);
    assert.equal(magicMatches("text/csv", text("a,b\n1,2")), true);
    assert.equal(magicMatches("text/plain", bytes(0xff, 0xfe, 0x00)), false);
    assert.equal(magicMatches("text/plain", text("a\0b")), false);
    assert.equal(magicMatches("text/plain", text("  <svg onload=x>")), false);
    assert.equal(magicMatches("text/plain", text("<!DOCTYPE html><p>")), false);
  });

  it("requires valid JSON for application/json", () => {
    assert.equal(magicMatches("application/json", text('{"a":1}')), true);
    assert.equal(magicMatches("application/json", text("{a:1}")), false);
  });

  it("allowlists only known types", () => {
    assert.equal(isAllowedType("image/png"), true);
    assert.equal(isAllowedType("image/svg+xml"), false);
    assert.equal(isAllowedType("text/html"), false);
  });
});
