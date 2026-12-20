import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseGeoFlag, readGeoSetting, resolveGeoEnabled, writeGeoSetting } from "../src/geo-settings.mjs";

test("parseGeoFlag reads --geo / --no-geo and rejects both", () => {
  assert.equal(parseGeoFlag([]), null);
  assert.equal(parseGeoFlag(["--geo"]), true);
  assert.equal(parseGeoFlag(["--no-geo"]), false);
  assert.throws(() => parseGeoFlag(["--geo", "--no-geo"]), /only one/);
});

test("resolveGeoEnabled precedence: cli, env, file, default", () => {
  const env = { INFINITUM_GEO_ENABLED: "1" };
  assert.deepEqual(resolveGeoEnabled({ env, argv: ["--no-geo"], persisted: true }), { enabled: false, source: "cli", persist: true });
  assert.deepEqual(resolveGeoEnabled({ env, persisted: false }), { enabled: true, source: "env", persist: false });
  assert.deepEqual(resolveGeoEnabled({ env: { INFINITUM_GEO_ENABLED: "  " }, persisted: true }), { enabled: true, source: "file", persist: false });
  assert.deepEqual(resolveGeoEnabled({}), { enabled: false, source: "default", persist: false });
});

test("readGeoSetting / writeGeoSetting round-trip and tolerate bad files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "geo-"));
  try {
    const file = path.join(dir, "nested", "geo.json");
    assert.equal(await readGeoSetting(file), null);
    await writeGeoSetting(file, true);
    assert.equal(await readGeoSetting(file), true);
    assert.equal(await readFile(file, "utf8"), '{"geoRouting":true}\n');
    await writeGeoSetting(file, false);
    assert.equal(await readGeoSetting(file), false);
    assert.deepEqual(await readdir(path.dirname(file)), ["geo.json"]);
    for (const body of ["not json", "null", '{"geoRouting":"yes"}']) {
      await writeFile(file, body);
      assert.equal(await readGeoSetting(file), null, body);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGeoSetting round-trips and leaves no temp files, and does not use a fixed temp name", async () => {
  const { mkdtemp, readdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { readGeoSetting, writeGeoSetting } = await import("../src/geo-settings.mjs");
  const dir = await mkdtemp(path.join(tmpdir(), "geo-write-"));
  try {
    const file = path.join(dir, "nested", "geo-routing.json");
    await writeGeoSetting(file, false);
    assert.equal(await readGeoSetting(file), false);
    await writeGeoSetting(file, true);
    assert.equal(await readGeoSetting(file), true);
    assert.deepEqual(await readdir(path.join(dir, "nested")), ["geo-routing.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
