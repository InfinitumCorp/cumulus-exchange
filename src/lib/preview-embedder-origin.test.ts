import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isGrokEmbedderOrigin,
  isSandboxPreviewGuestHost,
  resolveParentEmbedderOrigin,
} from "./preview-embedder-origin.ts";

describe("isGrokEmbedderOrigin", () => {
  it("accepts grok.com, its subdomains and loopback", () => {
    assert.equal(isGrokEmbedderOrigin("https://grok.com"), true);
    assert.equal(isGrokEmbedderOrigin("https://app.GROK.com"), true);
    assert.equal(isGrokEmbedderOrigin("http://localhost:3000"), true);
    assert.equal(isGrokEmbedderOrigin("http://127.0.0.1:5173"), true);
    assert.equal(isGrokEmbedderOrigin("http://[::1]:8080"), true);
  });

  it("rejects look-alikes, other schemes and garbage", () => {
    assert.equal(isGrokEmbedderOrigin("https://evilgrok.com"), false);
    assert.equal(isGrokEmbedderOrigin("https://grok.com.evil.net"), false);
    assert.equal(isGrokEmbedderOrigin("ftp://grok.com"), false);
    assert.equal(isGrokEmbedderOrigin("javascript:alert(1)"), false);
    assert.equal(isGrokEmbedderOrigin("not a url"), false);
    assert.equal(isGrokEmbedderOrigin(""), false);
  });
});

describe("isSandboxPreviewGuestHost", () => {
  it("matches the sandbox apex and subdomains only", () => {
    assert.equal(isSandboxPreviewGuestHost("grok-sandbox.com"), true);
    assert.equal(isSandboxPreviewGuestHost("Abc.Grok-Sandbox.com"), true);
    assert.equal(isSandboxPreviewGuestHost("evilgrok-sandbox.com"), false);
    assert.equal(isSandboxPreviewGuestHost("grok-sandbox.com.evil.net"), false);
  });
});

describe("resolveParentEmbedderOrigin", () => {
  it("returns null when the page is top-level", () => {
    assert.equal(resolveParentEmbedderOrigin(true, "https://grok.com/x"), null);
  });

  it("returns the trusted embedder origin from the referrer or ancestor", () => {
    assert.equal(resolveParentEmbedderOrigin(false, "https://grok.com/chat/1"), "https://grok.com");
    assert.equal(
      resolveParentEmbedderOrigin(false, "", "https://www.grok.com"),
      "https://www.grok.com",
    );
    assert.equal(resolveParentEmbedderOrigin(false, "", "grok.com"), "https://grok.com");
  });

  it("falls through a bad referrer to a good ancestor", () => {
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://evil.net/", "https://grok.com"),
      "https://grok.com",
    );
    assert.equal(
      resolveParentEmbedderOrigin(false, "%%%", "https://grok.com"),
      "https://grok.com",
    );
  });

  it("refuses untrusted parents for ordinary guest hosts", () => {
    assert.equal(resolveParentEmbedderOrigin(false, "https://evil.net/", null, "app.example.com"), null);
    assert.equal(resolveParentEmbedderOrigin(false, "", null), null);
    assert.equal(resolveParentEmbedderOrigin(false, "data:text/html,hi"), null);
  });

  it("trusts any http(s) parent when the guest is a sandbox preview", () => {
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://host.example/", null, "x.grok-sandbox.com"),
      "https://host.example",
    );
  });

  it("pairs <label>.preview.<domain> guests with <domain> or grok.<domain> parents only", () => {
    const guest = "abc.preview.example.org";
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://example.org/p", null, guest),
      "https://example.org",
    );
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://grok.example.org/", null, guest),
      "https://grok.example.org",
    );
    assert.equal(resolveParentEmbedderOrigin(false, "https://evil.org/", null, guest), null);
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://sub.example.org/", null, guest),
      null,
    );
    // A dotted label or a bare TLD after ".preview." is not a remint pair.
    assert.equal(
      resolveParentEmbedderOrigin(false, "https://example.org/", null, "a.b.preview.example.org"),
      null,
    );
    assert.equal(resolveParentEmbedderOrigin(false, "https://org/", null, "abc.preview.org"), null);
  });
});
