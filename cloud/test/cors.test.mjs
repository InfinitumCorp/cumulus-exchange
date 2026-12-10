import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { corsHeaders } from "../src/config.mjs";

test("CORS preflight allows every x- request header the cloud API reads", async () => {
  const allowed = corsHeaders("https://mail.cumuluscloud.app", ["https://mail.cumuluscloud.app"])["access-control-allow-headers"]
    .split(",")
    .map((name) => name.trim());
  const sources = await Promise.all(
    ["drive.mjs", "parity.mjs", "server.mjs"].map((name) =>
      readFile(new URL(`../src/${name}`, import.meta.url), "utf8").catch(() => ""),
    ),
  );
  const read = new Set();
  for (const source of sources) for (const match of source.matchAll(/headers\["(x-[a-z-]+)"\]/g)) read.add(match[1]);
  assert.ok(read.size > 0);
  for (const name of [...read, "authorization", "content-type"]) assert.ok(allowed.includes(name), `must allow ${name}`);
  assert.deepEqual(corsHeaders("https://evil.example", ["https://mail.cumuluscloud.app"]), {});
});
