import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completionHtml, readCookie } from "./popup-html.ts";

const req = (cookie?: string) => new Request("https://app.test/auth/popup", { headers: cookie ? { cookie } : {} });

describe("popup readCookie", () => {
  it("returns null without a cookie header or a match", () => {
    assert.equal(readCookie(req(), "s"), null);
    assert.equal(readCookie(req("a=1; b=2"), "s"), null);
  });
  it("matches the exact name, keeps '=' in values and decodes", () => {
    assert.equal(readCookie(req("xs=no; s=abc=def.ghi"), "s"), "abc=def.ghi");
    assert.equal(readCookie(req("s=a%20b"), "s"), "a b");
  });
  it("returns the raw value when it is not valid percent-encoding, and skips junk parts", () => {
    assert.equal(readCookie(req("; =x; s=%E0%A4%A"), "s"), "%E0%A4%A");
  });
});

describe("popup completionHtml", () => {
  it("embeds the message as JSON and cannot be broken out of the script block", () => {
    const html = completionHtml({ source: "grok-auth-popup", token: null, error: "</script><script>alert(1)</script>" });
    assert.ok(!html.includes("</script><script>alert(1)"));
    const m = html.match(/id="grok-auth-popup-msg">([^]*?)<\/script>/);
    assert.ok(m);
    assert.equal(JSON.parse(m![1]).error, "</script><script>alert(1)</script>");
  });
  it("carries the token to the opener's own origin only", () => {
    const html = completionHtml({ source: "grok-auth-popup", token: "tok" });
    assert.match(html, /"token":"tok"/);
    assert.match(html, /postMessage\(msg, window\.location\.origin\)/);
  });
});
