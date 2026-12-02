import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Dataset } from "./model.ts";
import { seedDatasets } from "./seed.ts";
import {
  REGION_CENTER,
  assetFixes,
  decodeSse,
  drift,
  encodeSse,
  createPreviewFeed,
  positionOf,
  type AssetFix,
  type AssetTick,
} from "./stream.ts";

function sampleDataset(overrides: Partial<Dataset> = {}): Dataset {
  const base = seedDatasets()[0];
  assert.ok(base, "seed has at least one dataset");
  return { ...base, ...overrides };
}

describe("positionOf", () => {
  it("uses the centre of the bounding box when one is present", () => {
    const at = positionOf(sampleDataset({ bbox: [-10, 0, 10, 20], region: "lhr" }));
    assert.deepEqual(at, { lat: 10, lon: 0 });
  });

  it("falls back to the region centre when there is no bounding box", () => {
    const dataset = sampleDataset({ bbox: undefined, region: "nrt" });
    assert.deepEqual(positionOf(dataset), REGION_CENTER.nrt);
  });
});

describe("assetFixes", () => {
  it("keeps only listed and sold datasets, and drops drafts and revoked ones", () => {
    const fixes = assetFixes([
      sampleDataset({ id: "d_listed", status: "listed" }),
      sampleDataset({ id: "d_sold", status: "sold" }),
      sampleDataset({ id: "d_draft", status: "draft" }),
      sampleDataset({ id: "d_revoked", status: "revoked" }),
    ]);
    assert.deepEqual(fixes.map((fix) => fix.datasetId), ["d_listed", "d_sold"]);
  });

  it("names the fix after the dataset and marks aggregates as datasets, other modalities as assets", () => {
    const fixes = assetFixes([
      sampleDataset({ id: "d_agg", status: "listed", modality: "aggregate" }),
      sampleDataset({ id: "d_sar", status: "listed", modality: "sar", title: "SAR scene" }),
    ]);
    assert.equal(fixes[0]?.id, "asset_d_agg");
    assert.equal(fixes[0]?.kind, "dataset");
    assert.equal(fixes[1]?.kind, "asset");
    assert.equal(fixes[1]?.title, "SAR scene");
  });
});

describe("drift", () => {
  const fix: AssetFix = {
    id: "asset_d1",
    datasetId: "d1",
    title: "Scene",
    kind: "asset",
    lat: 10,
    lon: 20,
  };

  it("never moves an aggregate dataset", () => {
    const still = { ...fix, kind: "dataset" as const };
    assert.equal(drift(still, 5), still);
  });

  it("moves an asset by a bounded, deterministic step", () => {
    assert.deepEqual(drift(fix, 0), { ...fix, lat: 9.97, lon: 19.97 });
    assert.deepEqual(drift(fix, 7), { ...fix, lat: 10.04, lon: 20.04 });
    assert.deepEqual(drift(fix, 8), drift(fix, 0), "the step repeats every eight ticks");
  });
});

describe("SSE frame codec", () => {
  const tick: AssetTick = {
    id: "asset_d1",
    datasetId: "d1",
    lat: 1.5,
    lon: -2.25,
    at: "2026-12-03T00:00:00.000Z",
    seq: 3,
  };

  it("round-trips a tick through encodeSse and decodeSse", () => {
    const frame = encodeSse(tick);
    assert.ok(frame.startsWith("event: asset\n"));
    assert.ok(frame.endsWith("\n\n"));
    assert.deepEqual(decodeSse(frame), tick);
  });

  it("returns null for a frame with no data line", () => {
    assert.equal(decodeSse("event: asset\n\n"), null);
  });

  it("returns null for malformed JSON", () => {
    assert.equal(decodeSse("event: asset\ndata: {not json\n\n"), null);
  });

  it("returns null when a required field is missing or has the wrong type", () => {
    const missingSeq = `event: asset\ndata: ${JSON.stringify({ ...tick, seq: undefined })}\n\n`;
    const stringLat = `event: asset\ndata: ${JSON.stringify({ ...tick, lat: "1.5" })}\n\n`;
    assert.equal(decodeSse(missingSeq), null);
    assert.equal(decodeSse(stringLat), null);
  });

  it("defaults a missing timestamp to an empty string", () => {
    const frame = `event: asset\ndata: ${JSON.stringify({ ...tick, at: undefined })}\n\n`;
    assert.equal(decodeSse(frame)?.at, "");
  });
});

describe("createPreviewFeed", () => {
  it("emits a decoded asset tick on each interval and stops when asked", async () => {
    const feed = createPreviewFeed(
      [sampleDataset({ id: "d_sar", status: "listed", modality: "sar", bbox: undefined, region: "fra" })],
      1,
    );
    const ticks: AssetTick[] = [];
    const firstTick = new Promise<void>((resolve) => {
      feed.subscribe((tick) => {
        ticks.push(tick);
        resolve();
      });
    });
    feed.start();
    await firstTick;
    feed.stop();

    const [tick] = ticks;
    assert.ok(tick);
    assert.equal(tick.datasetId, "d_sar");
    assert.equal(tick.seq, 1);
    assert.ok(Number.isFinite(Date.parse(tick.at)));

    const settled = ticks.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ticks.length, settled, "no ticks arrive after stop()");
  });

  it("snapshot returns copies, so callers cannot change the feed's state", () => {
    const feed = createPreviewFeed([sampleDataset({ id: "d_sar", status: "listed", modality: "sar" })]);
    const [copy] = feed.snapshot();
    assert.ok(copy);
    copy.lat = 999;
    assert.notEqual(feed.snapshot()[0]?.lat, 999);
  });
});
