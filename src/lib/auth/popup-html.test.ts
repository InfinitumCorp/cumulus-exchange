import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completionHtml, readCookie } from "./popup-html.ts";

const payloadOf = (html: string) => {
  const m = html.match(/<script type="application\/json" id="grok-auth-popup-msg">([\s\S]*?)<\/script>/);
  assert.ok(m, "payload block present");
  return m[1];
};

describe("completionHtml", () => {
  it("embeds the message as JSON that round-trips", () => {
    const msg = { source: "grok-auth-popup" as const, token: "abc.def", error: undefined };
    assert.deepEqual(JSON.parse(payloadOf(completionHtml(msg))), { source: "grok-auth-popup", token: "abc.def" });
  });

  it("cannot be broken out of the JSON block by a hostile error string", () => {
    const html = completionHtml({ source: "grok-auth-popup", token: null, error: "</script><script>alert(1)</script>" });
    const payload = payloadOf(html);
    assert.ok(!payload.includes("<"));
    assert.equal(JSON.parse(payload).error, "</script><script>alert(1)</script>");
    assert.equal(html.match(/<script/g)?.length, 2, "only the two intended script tags");
  });

  it("posts only to its own origin", () => {
    assert.match(completionHtml({ source: "grok-auth-popup", token: null }), /postMessage\(msg, window\.location\.origin\)/);
  });
});

describe("readCookie", () => {
  const req = (cookie?: string) => new Request("https://x.test/", cookie ? { headers: { cookie } } : {});

  it("returns null without a cookie header or a match", () => {
    assert.equal(readCookie(req(), "a"), null);
    assert.equal(readCookie(req("b=1"), "a"), null);
  });

  it("matches the exact name only", () => {
    assert.equal(readCookie(req("xa=1; a=2"), "a"), "2");
    assert.equal(readCookie(req("a2=1"), "a"), null);
  });

  it("keeps '=' inside values and decodes escapes", () => {
    assert.equal(readCookie(req("a=x=y%3D"), "a"), "x=y=");
  });

  it("returns the raw value when the escape is malformed", () => {
    assert.equal(readCookie(req("a=%E0%A4%A"), "a"), "%E0%A4%A");
  });
});
