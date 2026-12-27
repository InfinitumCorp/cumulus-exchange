import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { checkedOutputPath, checkedUrl, timeoutMs } from "./browser-guard.mjs";

class Exit extends Error {}

describe("browser-guard", () => {
  const real = { exit: process.exit, error: console.error, env: process.env.BROWSER_ALLOW_EXTERNAL_HOST };
  let errors;
  beforeEach(() => {
    errors = [];
    delete process.env.BROWSER_ALLOW_EXTERNAL_HOST;
    console.error = (m) => errors.push(String(m));
    process.exit = (code) => {
      throw Object.assign(new Exit("exit"), { code });
    };
  });
  afterEach(() => {
    process.exit = real.exit;
    console.error = real.error;
    if (real.env === undefined) delete process.env.BROWSER_ALLOW_EXTERNAL_HOST;
    else process.env.BROWSER_ALLOW_EXTERNAL_HOST = real.env;
  });

  const rejects = (fn, pattern) => {
    assert.throws(fn, (e) => e instanceof Exit && e.code === 1);
    assert.match(errors.join("\n"), pattern);
  };

  it("accepts http/https loopback URLs and returns them unchanged", () => {
    for (const url of ["http://127.0.0.1:8080/", "https://localhost/x?y=1", "http://[::1]:3000/"]) {
      assert.equal(checkedUrl(url), url);
    }
  });

  it("rejects non-http schemes", () => {
    for (const url of ["file:///root/.grok/auth.json", "data:text/html,hi", "chrome://version", "view-source:http://localhost/"]) {
      rejects(() => checkedUrl(url), /http\/https|valid URL/);
    }
  });

  it("rejects unparseable URLs", () => {
    rejects(() => checkedUrl("not a url"), /not a valid URL/);
  });

  it("rejects external hosts, including look-alikes, unless opted in", () => {
    rejects(() => checkedUrl("https://example.com/"), /not a loopback host/);
    rejects(() => checkedUrl("http://localhost.evil.example/"), /not a loopback host/);
    rejects(() => checkedUrl("http://127.0.0.1.evil.example/"), /not a loopback host/);
    process.env.BROWSER_ALLOW_EXTERNAL_HOST = "1";
    assert.equal(checkedUrl("https://example.com/"), "https://example.com/");
  });

  it("only treats BROWSER_ALLOW_EXTERNAL_HOST=1 as the opt-out", () => {
    process.env.BROWSER_ALLOW_EXTERNAL_HOST = "true";
    rejects(() => checkedUrl("https://example.com/"), /not a loopback host/);
  });

  it("allows output paths strictly inside an allowed directory", () => {
    const dir = resolve(tmpdir(), "shots");
    assert.equal(checkedOutputPath(resolve(dir, "a.png"), [dir]), resolve(dir, "a.png"));
    assert.equal(checkedOutputPath(resolve(dir, "sub", "a.png"), [dir + sep]), resolve(dir, "sub", "a.png"));
  });

  it("rejects traversal, sibling-prefix and the directory itself", () => {
    const dir = resolve(tmpdir(), "shots");
    rejects(() => checkedOutputPath(resolve(dir, "..", "evil.png"), [dir]), /screenshot path must be under/);
    rejects(() => checkedOutputPath(dir + "-evil" + sep + "a.png", [dir]), /must be under/);
    rejects(() => checkedOutputPath(dir, [dir]), /must be under/);
    rejects(() => checkedOutputPath(resolve(dir, "x"), [resolve(tmpdir(), "other")], "pdf"), /pdf path must be under/);
  });
});

describe("timeoutMs", () => {
  it("accepts positive numbers and falls back for unusable values", () => {
    assert.equal(timeoutMs("1500"), 1500);
    for (const bad of [undefined, "", "abc", "0", "-5", "Infinity"]) assert.equal(timeoutMs(bad), 45000, String(bad));
    assert.equal(timeoutMs("x", 10), 10);
  });
});
