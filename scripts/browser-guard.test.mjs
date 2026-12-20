import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { checkedOutputPath, checkedUrl } from "./browser-guard.mjs";

class Exit extends Error {}

describe("browser-guard", () => {
  let errors;
  const savedEnv = process.env.BROWSER_ALLOW_EXTERNAL_HOST;

  beforeEach(() => {
    errors = [];
    delete process.env.BROWSER_ALLOW_EXTERNAL_HOST;
    mock.method(process, "exit", (code) => {
      throw Object.assign(new Exit("exit"), { code });
    });
    mock.method(console, "error", (msg) => errors.push(JSON.parse(msg)));
  });

  afterEach(() => {
    mock.restoreAll();
    if (savedEnv === undefined) delete process.env.BROWSER_ALLOW_EXTERNAL_HOST;
    else process.env.BROWSER_ALLOW_EXTERNAL_HOST = savedEnv;
  });

  const rejects = (fn, pattern) => {
    assert.throws(fn, (e) => e instanceof Exit && e.code === 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].ok, false);
    assert.match(errors[0].error, pattern);
  };

  it("accepts loopback http and https URLs unchanged", () => {
    for (const u of ["http://localhost:8080/", "https://127.0.0.1/x", "http://[::1]:3000/"]) {
      assert.equal(checkedUrl(u), u);
    }
  });

  it("rejects non-http protocols", () => {
    rejects(() => checkedUrl("file:///root/.grok/auth.json"), /only http\/https/);
  });

  it("rejects unparseable URLs", () => {
    rejects(() => checkedUrl("not a url"), /not a valid URL/);
  });

  it("rejects non-loopback hosts unless explicitly allowed", () => {
    rejects(() => checkedUrl("https://example.com/"), /not a loopback host/);
    process.env.BROWSER_ALLOW_EXTERNAL_HOST = "1";
    assert.equal(checkedUrl("https://example.com/"), "https://example.com/");
  });

  it("rejects look-alike loopback hostnames", () => {
    rejects(() => checkedUrl("http://localhost.evil.com/"), /not a loopback host/);
  });

  it("accepts output paths strictly inside an allowed directory", () => {
    const dir = resolve("allowed-out");
    assert.equal(checkedOutputPath(`${dir}${sep}a.png`, [dir]), `${dir}${sep}a.png`);
  });

  it("rejects traversal, sibling-prefix and the directory itself", () => {
    const dir = resolve("allowed-out");
    rejects(() => checkedOutputPath(`${dir}${sep}..${sep}evil.png`, [dir]), /must be under/);
    errors.length = 0;
    rejects(() => checkedOutputPath(`${dir}-evil${sep}a.png`, [dir]), /must be under/);
    errors.length = 0;
    rejects(() => checkedOutputPath(dir, [dir], "capture"), /capture path must be under/);
  });
});
