import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { acceptDisplayName, isAllowedType, magicMatches, sanitizeDisplayName } from "./magic.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe("isAllowedType", () => {
  it("accepts only the allowlisted media types", () => {
    assert.equal(isAllowedType("image/jpeg"), true);
    assert.equal(isAllowedType("application/vnd.cumulus.sealed"), true);
  });

  it("refuses types outside the allowlist, including SVG and executables", () => {
    assert.equal(isAllowedType("image/svg+xml"), false);
    assert.equal(isAllowedType("application/x-msdownload"), false);
    assert.equal(isAllowedType("IMAGE/JPEG"), false);
    assert.equal(isAllowedType(""), false);
  });
});

describe("magicMatches: binary types", () => {
  it("checks the JPEG, PNG and GIF signatures", () => {
    assert.equal(magicMatches("image/jpeg", bytes(0xff, 0xd8, 0xff, 0xe0)), true);
    assert.equal(magicMatches("image/jpeg", bytes(0xff, 0xd8, 0x00, 0xe0)), false);
    assert.equal(magicMatches("image/png", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), true);
    assert.equal(magicMatches("image/png", bytes(0x89, 0x50, 0x4e, 0x47)), false);
    assert.equal(magicMatches("image/gif", text("GIF89a....")), true);
    assert.equal(magicMatches("image/gif", text("GIF87a....")), true);
    assert.equal(magicMatches("image/gif", text("GIF8")), false);
  });

  it("checks WebP as RIFF with a WEBP tag at offset 8", () => {
    assert.equal(magicMatches("image/webp", text("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ")), true);
    assert.equal(magicMatches("image/webp", text("RIFF\u0000\u0000\u0000\u0000WAVEfmt ")), false);
  });

  it("checks PDF, WebM and sealed-file headers", () => {
    assert.equal(magicMatches("application/pdf", text("%PDF-1.7\n")), true);
    assert.equal(magicMatches("application/pdf", text("%PS-Adobe")), false);
    assert.equal(magicMatches("video/webm", bytes(0x1a, 0x45, 0xdf, 0xa3)), true);
    assert.equal(magicMatches("video/webm", bytes(0x1a, 0x45, 0xdf)), false);

    const sealed = new Uint8Array(33);
    sealed.set(text("CMLS"), 0);
    sealed[4] = 1;
    assert.equal(magicMatches("application/vnd.cumulus.sealed", sealed), true);
    sealed[4] = 2;
    assert.equal(magicMatches("application/vnd.cumulus.sealed", sealed), false);
    const short = new Uint8Array(32);
    short.set(text("CMLS"), 0);
    short[4] = 1;
    assert.equal(magicMatches("application/vnd.cumulus.sealed", short), false);
  });

  it("needs more than 12 bytes and an ftyp box for MP4", () => {
    const mp4 = new Uint8Array(13);
    mp4.set(text("\u0000\u0000\u0000\u0018ftyp"), 0);
    assert.equal(magicMatches("video/mp4", mp4), true);
    assert.equal(magicMatches("video/mp4", mp4.slice(0, 12)), false);
    const noBox = new Uint8Array(16);
    assert.equal(magicMatches("video/mp4", noBox), false);
  });
});

describe("magicMatches: text types", () => {
  it("accepts plain UTF-8 text and CSV", () => {
    assert.equal(magicMatches("text/plain", text("hello, world")), true);
    assert.equal(magicMatches("text/csv", text("a,b\n1,2\n")), true);
  });

  it("refuses NUL bytes, invalid UTF-8 and markup disguised as text", () => {
    assert.equal(magicMatches("text/plain", text("abc\u0000def")), false);
    assert.equal(magicMatches("text/plain", bytes(0xff, 0xfe, 0x41)), false);
    assert.equal(magicMatches("text/plain", text("  <svg onload=alert(1)>")), false);
    assert.equal(magicMatches("text/csv", text("<!DOCTYPE html><html>")), false);
    assert.equal(magicMatches("text/plain", text("<HTML>")), false);
  });

  it("requires JSON to parse", () => {
    assert.equal(magicMatches("application/json", text('{"a":1}')), true);
    assert.equal(magicMatches("application/json", text("{not json")), false);
    assert.equal(magicMatches("application/json", text("<html>")), false);
  });
});

describe("sanitizeDisplayName", () => {
  it("strips path separators and control characters", () => {
    assert.equal(sanitizeDisplayName("../../etc/passwd"), "etcpasswd");
    assert.equal(sanitizeDisplayName("a\\b/c"), "abc");
    assert.equal(sanitizeDisplayName("a\u0000b\nc\u007f"), "abc");
  });

  it("falls back to 'file' when nothing usable is left", () => {
    assert.equal(sanitizeDisplayName(null), "file");
    assert.equal(sanitizeDisplayName("   "), "file");
    assert.equal(sanitizeDisplayName(" ../ "), "file");
  });

  it("caps the label at 180 characters", () => {
    assert.equal(sanitizeDisplayName("x".repeat(300)).length, 180);
  });

  it("keeps ordinary names unchanged", () => {
    assert.equal(sanitizeDisplayName("Q3 plan (final).pdf"), "Q3 plan (final).pdf");
  });
});

describe("acceptDisplayName", () => {
  it("keeps a well-formed client-sealed label as opaque text", () => {
    const sealed = `cmls1.${"A".repeat(16)}_-`;
    assert.equal(acceptDisplayName(sealed), sealed);
  });

  it("sanitises anything that only looks sealed", () => {
    assert.equal(acceptDisplayName("cmls1.short"), "cmls1.short");
    assert.equal(acceptDisplayName(`cmls1.${"A".repeat(16)}/evil`), `cmls1.${"A".repeat(16)}evil`);
  });

  it("trims plain labels and falls back for empty input", () => {
    assert.equal(acceptDisplayName("  notes.txt  "), "notes.txt");
    assert.equal(acceptDisplayName(null), "file");
  });
});
