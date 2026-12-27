// @ts-check

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseGeoFlag,
  readGeoSetting,
  resolveGeoEnabled,
  writeGeoSetting,
} from "../src/geo-settings.mjs";

test("parseGeoFlag reads --geo / --no-geo and rejects both", () => {
  assert.equal(parseGeoFlag([]), null);
  assert.equal(parseGeoFlag(["--other", "--geo"]), true);
  assert.equal(parseGeoFlag(["--no-geo"]), false);
  assert.throws(() => parseGeoFlag(["--no-geo", "--geo"]), /only one/);
});

test("resolveGeoEnabled ignores a blank env value and falls through to the file", () => {
  const out = resolveGeoEnabled({ env: { INFINITUM_GEO_ENABLED: "  " }, persisted: false });
  assert.deepEqual(out, { enabled: false, source: "file", persist: false });
  assert.equal(resolveGeoEnabled({ env: { INFINITUM_GEO_ENABLED: "" }, persisted: true }).enabled, true);
});

test("readGeoSetting returns null for missing, corrupt or non-boolean settings", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "geo-settings-"));
  try {
    const file = path.join(dir, "geo-routing.json");
    assert.equal(await readGeoSetting(file), null);
    for (const body of ["not json", "null", "42", "{}", '{"geoRouting":"true"}', '{"geoRouting":1}']) {
      await writeFile(file, body);
      assert.equal(await readGeoSetting(file), null, body);
    }
    await writeFile(file, '{"geoRouting":true}');
    assert.equal(await readGeoSetting(file), true);
    await writeFile(file, '{"geoRouting":false}');
    assert.equal(await readGeoSetting(file), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGeoSetting creates parent dirs, round-trips and leaves no temp file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "geo-settings-"));
  try {
    const file = path.join(dir, "nested", "deeper", "geo-routing.json");
    await writeGeoSetting(file, true);
    assert.equal(await readGeoSetting(file), true);
    await writeGeoSetting(file, false);
    assert.equal(await readGeoSetting(file), false);
    assert.deepEqual(await readdir(path.dirname(file)), ["geo-routing.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
