import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

test("a failed eager PGLite bootstrap is logged; the process stays up and getSql() reports the error", async () => {
  // A regular file where the data directory should be: PGLite cannot open it.
  const notADir = join(mkdtempSync(join(tmpdir(), "db-boot-")), "file");
  writeFileSync(notADir, "x");
  const dbUrl = pathToFileURL(join(import.meta.dirname, "db.ts")).href;
  const code = `
    const db = await import(${JSON.stringify(dbUrl)});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try { await db.getSql(); console.log("GETSQL-OK"); } catch { console.log("GETSQL-REJECTS"); }
    console.log("ALIVE");
  `;
  const env = { ...process.env, CUMULUS_PGLITE_DIR: notADir, DATABASE_URL: "" };
  const { stdout } = await run(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
    env,
    timeout: 60_000,
  });
  assert.match(stdout, /GETSQL-REJECTS/);
  assert.match(stdout, /ALIVE/);
});
