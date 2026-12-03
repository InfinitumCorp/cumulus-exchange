import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { REV_SHARE, SESSION_CID } from "./model.ts";
import { seedBooks, seedDatasets } from "./seed.ts";

describe("seed catalog", () => {
  const datasets = seedDatasets();

  it("has unique ids, each with the ds_ prefix", () => {
    const ids = datasets.map((dataset) => dataset.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.ok(id.startsWith("ds_"), `${id} has the ds_ prefix`);
  });

  it("lists every seed dataset at the owner share with a positive price", () => {
    for (const dataset of datasets) {
      assert.equal(dataset.status, "listed", `${dataset.id} is listed`);
      assert.equal(dataset.revSharePct, REV_SHARE, `${dataset.id} uses the ${REV_SHARE}% owner share`);
      assert.ok(dataset.priceUsd > 0, `${dataset.id} has a positive price`);
      assert.ok(dataset.sizeEstimate > 0, `${dataset.id} has a positive size estimate`);
      assert.ok(!Number.isNaN(Date.parse(dataset.createdAt)), `${dataset.id} has a valid createdAt`);
      assert.ok(dataset.ownerCid.length > 0, `${dataset.id} has an owner`);
      assert.ok(dataset.scopes.length > 0, `${dataset.id} declares at least one scope`);
    }
  });

  it("keeps each schema, column list and sample row in agreement", () => {
    for (const dataset of datasets) {
      assert.ok(dataset.columns.length > 0, `${dataset.id} has columns`);
      assert.equal(dataset.schema, dataset.columns.join(","), `${dataset.id} schema matches its columns`);
      assert.ok(dataset.rows.length > 0, `${dataset.id} has sample rows`);
      const columns = [...dataset.columns].sort();
      for (const row of dataset.rows) {
        assert.deepEqual(Object.keys(row).sort(), columns, `${dataset.id} row has exactly its columns`);
      }
    }
  });

  it("seeds Spectre as accepted by its session-person owner, and a Firm offer open to Northline", () => {
    const books = seedBooks();
    const spectre = books.licenses.find((license) => license.datasetId === "ds_spectre");
    assert.ok(spectre, "ds_spectre has a license");
    assert.equal(spectre.phase, "accepted");
    assert.equal(spectre.ownerCid, SESSION_CID);
    assert.equal(spectre.licenseeCid, "cid_harbor");

    const firm = books.licenses.find((license) => license.datasetId === "ds_firm");
    assert.ok(firm, "ds_firm has an offered license");
    assert.equal(firm.phase, "offered");
    assert.equal(firm.licenseeCid, "cid_north");
    assert.equal(firm.ownerCid, datasets.find((dataset) => dataset.id === "ds_firm")?.ownerCid);
  });
});
