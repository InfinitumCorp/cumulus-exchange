import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// firm-suite.css is a copy of the canonical FIRM Suite stylesheet; change it at the source.
const vendored = new Set(["src/lib/firm/firm-suite.css"]);

test("product UI source uses only black, white and grey", () => {
  const found = [];
  for (const entry of readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(css|tsx?)$/.test(entry.name) || entry.name.includes(".test.")) continue;
    const file = join(entry.parentPath, entry.name);
    const name = relative(root, file).split("\\").join("/");
    if (vendored.has(name)) continue;
    const text = readFileSync(file, "utf8");
    for (const [color, hex] of text.matchAll(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi)) {
      const full = hex.length < 6 ? [...hex].map((c) => c + c).join("") : hex;
      const [r, g, b] = [0, 2, 4].map((i) => full.slice(i, i + 2).toLowerCase());
      if (r !== g || g !== b) found.push(`${name}: ${color}`);
    }
    for (const [color, r, g, b] of text.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)[^)]*\)/g)) {
      if (r !== g || g !== b) found.push(`${name}: ${color}`);
    }
  }
  assert.deepEqual(found, []);
});
