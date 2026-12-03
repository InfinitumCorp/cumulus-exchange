// @ts-check

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseGeoFlag,
  readGeoSetting,
  resolveGeoEnabled,
  writeGeoSetting,
} from "../src/geo-settings.mjs";

/** @returns {Promise<string>} */
async function tempDir() {
  return mkdtemp(path.join(tmpdir(), "geo-settings-"));
}

test("parseGeoFlag reads only --geo and --no-geo, and refuses both", () => {
  assert.equal(parseGeoFlag([]), null);
  assert.equal(parseGeoFlag(["--port=8081", "--verbose"]), null);
  assert.equal(parseGeoFlag(["--geo"]), true);
  assert.equal(parseGeoFlag(["--no-geo"]), false);
  assert.equal(parseGeoFlag(["--geo", "--other"]), true);
  assert.throws(() => parseGeoFlag(["--no-geo", "--geo"]), /only one/);
});

test("a blank INFINITUM_GEO_ENABLED is unset, so the persisted file decides", () => {
  assert.deepEqual(resolveGeoEnabled({ env: { INFINITUM_GEO_ENABLED: "   " }, argv: [], persisted: true }), {
    enabled: true,
    source: "file",
    persist: false,
  });
});

test("a persisted file value is used without being written back", () => {
  assert.deepEqual(resolveGeoEnabled({ env: {}, argv: [], persisted: false }), {
    enabled: false,
    source: "file",
    persist: false,
  });
});

test("an explicit CLI flag is the only choice that is written back", () => {
  assert.deepEqual(resolveGeoEnabled({ env: { INFINITUM_GEO_ENABLED: "1" }, argv: ["--no-geo"] }), {
    enabled: false,
    source: "cli",
    persist: true,
  });
});

test("readGeoSetting returns null for a missing, corrupt or unexpected file", async () => {
  const dir = await tempDir();
  try {
    assert.equal(await readGeoSetting(path.join(dir, "absent.json")), null);

    const corrupt = path.join(dir, "corrupt.json");
    await writeFile(corrupt, "{ not json");
    assert.equal(await readGeoSetting(corrupt), null);

    const jsonNull = path.join(dir, "null.json");
    await writeFile(jsonNull, "null");
    assert.equal(await readGeoSetting(jsonNull), null);

    const wrongType = path.join(dir, "string.json");
    await writeFile(wrongType, JSON.stringify({ geoRouting: "yes" }));
    assert.equal(await readGeoSetting(wrongType), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGeoSetting creates the folder, stores a strict boolean and leaves no temp file", async () => {
  const dir = await tempDir();
  try {
    const file = path.join(dir, "nested", "geo.json");

    await writeGeoSetting(file, true);
    assert.equal(await readGeoSetting(file), true);
    assert.equal(await readFile(file, "utf8"), '{"geoRouting":true}\n');

    await writeGeoSetting(file, false);
    assert.equal(await readGeoSetting(file), false);

    // A non-boolean value is stored as off, never as a truthy string.
    /** @type {any} */
    const loose = "yes";
    await writeGeoSetting(file, loose);
    assert.equal(await readGeoSetting(file), false);
    assert.equal(await readFile(file, "utf8"), '{"geoRouting":false}\n');

    const leftovers = (await readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
