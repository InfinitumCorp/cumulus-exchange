import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seedBooks, seedDatasets } from "./seed.ts";

describe("exchange seed data", () => {
  const datasets = seedDatasets();

  it("has unique ids and non-empty metadata", () => {
    const ids = datasets.map((d) => d.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const d of datasets) {
      assert.ok(d.title && d.description && d.licenseTerms, d.id);
      assert.ok(d.scopes.length > 0, `${d.id} has scopes`);
      assert.ok(d.priceUsd > 0, `${d.id} has a positive price`);
    }
  });

  it("keeps columns, schema and sample rows consistent", () => {
    for (const d of datasets) {
      assert.equal(d.schema, d.columns.join(","), `${d.id} schema`);
      assert.ok(d.rows.length > 0, `${d.id} rows`);
      for (const row of d.rows) {
        assert.deepEqual(Object.keys(row).sort(), [...d.columns].sort(), `${d.id} row keys`);
      }
    }
  });

  it("uses valid timestamps and bounding boxes", () => {
    for (const d of datasets) {
      assert.ok(!Number.isNaN(Date.parse(d.createdAt)), `${d.id} createdAt`);
      if (d.bbox) {
        const [w, s, e, n] = d.bbox;
        assert.ok(w < e && s < n, `${d.id} bbox ordering`);
        assert.ok(w >= -180 && e <= 180 && s >= -90 && n <= 90, `${d.id} bbox range`);
      }
    }
  });

  it("returns a fresh copy on every call", () => {
    const a = seedDatasets();
    a[0].rows.length = 0;
    assert.ok(seedDatasets()[0].rows.length > 0);
  });

  it("builds books that cover every dataset without throwing", () => {
    const books = seedBooks();
    const listed = new Set(books.licenses.map((l) => l.datasetId));
    assert.ok(listed.has("ds_spectre") && listed.has("ds_firm"));
    for (const l of books.licenses) {
      assert.ok(datasets.some((d) => d.id === l.datasetId), `license for unknown dataset ${l.datasetId}`);
    }
  });
});
