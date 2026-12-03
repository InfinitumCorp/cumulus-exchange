import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isGrokEmbedderOrigin,
  isSandboxPreviewGuestHost,
  resolveParentEmbedderOrigin,
} from "./preview-embedder-origin.ts";

test("only grok.com, its subdomains and loopback hosts count as embedders", () => {
  assert.equal(isGrokEmbedderOrigin("https://grok.com"), true);
  assert.equal(isGrokEmbedderOrigin("https://app.grok.com"), true);
  assert.equal(isGrokEmbedderOrigin("https://GROK.COM"), true);
  assert.equal(isGrokEmbedderOrigin("http://localhost:3000"), true);
  assert.equal(isGrokEmbedderOrigin("http://127.0.0.1:5173"), true);
  assert.equal(isGrokEmbedderOrigin("http://[::1]:5173"), true);
});

test("look-alike hosts and other schemes are not embedders", () => {
  assert.equal(isGrokEmbedderOrigin("https://evil-grok.com"), false);
  assert.equal(isGrokEmbedderOrigin("https://grok.com.evil.com"), false);
  assert.equal(isGrokEmbedderOrigin("https://notgrok.com"), false);
  assert.equal(isGrokEmbedderOrigin("ftp://grok.com"), false);
  assert.equal(isGrokEmbedderOrigin("javascript:alert(1)"), false);
  assert.equal(isGrokEmbedderOrigin("not a url"), false);
  assert.equal(isGrokEmbedderOrigin(""), false);
});

test("sandbox guest hosts are matched by exact name or subdomain only", () => {
  assert.equal(isSandboxPreviewGuestHost("grok-sandbox.com"), true);
  assert.equal(isSandboxPreviewGuestHost("abc.grok-sandbox.com"), true);
  assert.equal(isSandboxPreviewGuestHost("evilgrok-sandbox.com"), false);
  assert.equal(isSandboxPreviewGuestHost("grok-sandbox.com.evil.com"), false);
});

test("a page embedding itself has no parent embedder origin", () => {
  assert.equal(resolveParentEmbedderOrigin(true, "https://grok.com/x"), null);
});

test("the referrer origin is used when it is a Grok embedder", () => {
  assert.equal(resolveParentEmbedderOrigin(false, "https://grok.com/app/123?x=1"), "https://grok.com");
  assert.equal(resolveParentEmbedderOrigin(false, "grok.com/app"), "https://grok.com");
});

test("the ancestor origin is tried when the referrer is not trusted", () => {
  assert.equal(
    resolveParentEmbedderOrigin(false, "https://evil.example", "https://grok.com"),
    "https://grok.com",
  );
  assert.equal(resolveParentEmbedderOrigin(false, "", "https://app.grok.com"), "https://app.grok.com");
});

test("an untrusted parent is refused when the guest is an ordinary host", () => {
  assert.equal(resolveParentEmbedderOrigin(false, "https://evil.example", null, "shop.example.org"), null);
  assert.equal(resolveParentEmbedderOrigin(false, "", undefined, ""), null);
  assert.equal(resolveParentEmbedderOrigin(false, "javascript:alert(1)"), null);
});

test("a remint preview pair accepts the matching parent only", () => {
  const guest = "abc123.preview.example.com";
  assert.equal(resolveParentEmbedderOrigin(false, "https://example.com", null, guest), "https://example.com");
  assert.equal(
    resolveParentEmbedderOrigin(false, "https://grok.example.com", null, guest),
    "https://grok.example.com",
  );
  assert.equal(resolveParentEmbedderOrigin(false, "https://evil.com", null, guest), null);
});

test("a remint guest with a dotted label is not a preview pair", () => {
  assert.equal(
    resolveParentEmbedderOrigin(false, "https://example.com", null, "a.b.preview.example.com"),
    null,
  );
});

test("any parent is accepted for a sandbox guest host", () => {
  assert.equal(
    resolveParentEmbedderOrigin(false, "https://anywhere.test/path", null, "p1.grok-sandbox.com"),
    "https://anywhere.test",
  );
});
