import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { resolve } from "./drive-alias-hook.mjs";

const root = join(import.meta.dirname, "..");
const passthrough = async (specifier) => ({ url: specifier });
const href = (...p) => pathToFileURL(join(root, ...p)).href;

describe("drive test alias hook", () => {
  it("maps @/ specifiers to an existing file under src/ with an extension", async () => {
    const out = await resolve("@/lib/drive/errors", {}, passthrough);
    assert.equal(out.url, href("src", "lib", "drive", "errors.ts"));
  });

  it("leaves an unknown @/ specifier for the default resolver", async () => {
    const out = await resolve("@/lib/does-not-exist", {}, passthrough);
    assert.equal(out.url, "@/lib/does-not-exist");
  });

  it("adds a missing extension to relative imports from src/", async () => {
    const parentURL = href("src", "lib", "drive", "service.ts");
    const out = await resolve("./errors", { parentURL }, passthrough);
    assert.equal(out.url, href("src", "lib", "drive", "errors.ts"));
  });

  it("does not rewrite relative imports from outside src/ or third_party/", async () => {
    const parentURL = href("scripts", "x.mjs");
    const out = await resolve("./errors", { parentURL }, passthrough);
    assert.equal(out.url, "./errors");
  });

  it("passes bare specifiers through untouched", async () => {
    const out = await resolve("node:fs", { parentURL: href("src", "a.ts") }, passthrough);
    assert.equal(out.url, "node:fs");
  });
});
