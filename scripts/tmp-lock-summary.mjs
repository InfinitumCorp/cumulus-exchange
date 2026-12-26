import { readFileSync } from "node:fs";

const text = readFileSync(process.env.TEMP + "/lock.diff", "utf8");
const lines = text.split(/\r?\n/);
const byFile = new Map();
let cur = null;
for (const l of lines) {
  const m = /^diff --git a\/(.*) b\/(.*)$/.exec(l);
  if (m) {
    cur = m[2];
    byFile.set(cur, 0);
    continue;
  }
  const entry = /^ {4}"?(node_modules\/[^/"]+)/.exec(l);
  if (cur && /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)) {
    const key = entry ? entry[1] : "(meta)";
    byFile.set(key, (byFile.get(key) ?? 0) + 1);
  }
}
const sorted = [...byFile.entries()].sort((a, b) => b[1] - a[1]);
console.log(sorted.slice(0, 20).map(([k, v]) => `${v} ${k}`).join("\n"));
console.log(`total entries touched: ${sorted.length}`);
