import assert from "node:assert/strict";
import { test } from "node:test";
import { seedBooks, seedDatasets } from "./seed.ts";

test("seed datasets have unique ids and consistent columns/rows", () => {
  const sets = seedDatasets();
  assert.ok(sets.length > 0);
  assert.equal(new Set(sets.map((d) => d.id)).size, sets.length);
  for (const d of sets) {
    assert.ok(d.priceUsd >= 0, d.id);
    assert.ok(!Number.isNaN(Date.parse(d.createdAt)), d.id);
    assert.ok(d.rows.length > 0, d.id);
    for (const row of d.rows) {
      for (const key of Object.keys(row)) assert.ok(d.columns.includes(key), `${d.id}: stray column ${key}`);
    }
  }
});

test("seedDatasets returns fresh copies each call", () => {
  const a = seedDatasets();
  a[0].title = "mutated";
  assert.notEqual(seedDatasets()[0].title, "mutated");
});

test("seedBooks lists every dataset and offers licenses on spectre and firm", () => {
  const books = seedBooks();
  const ids = seedDatasets().map((d) => d.id);
  assert.deepEqual(books.licenses.map((l) => l.datasetId).sort(), ["ds_firm", "ds_spectre"]);
  assert.ok(ids.includes("ds_spectre") && ids.includes("ds_firm"));
});
