import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Dataset } from "./model.ts";
import { assetFixes, createPreviewFeed, decodeSse, drift, encodeSse, positionOf, REGION_CENTER } from "./stream.ts";
import type { AssetTick } from "./stream.ts";

function ds(over: Partial<Dataset>): Dataset {
  return { id: "d1", title: "T", region: "fra", status: "listed", modality: "imagery", ...over } as unknown as Dataset;
}

describe("exchange preview stream", () => {
  it("positions by bbox centre, else region centre", () => {
    assert.deepEqual(positionOf(ds({ bbox: [10, 40, 20, 50] })), { lat: 45, lon: 15 });
    // Antimeridian-crossing boxes (west > east) centre on the date line, not the prime meridian.
    assert.deepEqual(positionOf(ds({ bbox: [170, -10, -170, 10] })), { lat: 0, lon: 180 });
    assert.deepEqual(positionOf(ds({ bbox: [160, 0, -150, 20] })), { lat: 10, lon: -175 });
    assert.deepEqual(positionOf(ds({ region: "syd" })), REGION_CENTER.syd);
  });

  it("only listed or sold datasets become fixes; aggregates are datasets", () => {
    const fixes = assetFixes([
      ds({ id: "a" }),
      ds({ id: "b", status: "sold", modality: "aggregate" } as Partial<Dataset>),
      ds({ id: "c", status: "draft" } as Partial<Dataset>),
    ]);
    assert.deepEqual(fixes.map((f) => [f.id, f.kind]), [["asset_a", "asset"], ["asset_b", "dataset"]]);
  });

  it("drift is bounded and leaves datasets still", () => {
    const [asset, dataset] = assetFixes([ds({ id: "a" }), ds({ id: "b", modality: "aggregate" } as Partial<Dataset>)]);
    assert.equal(drift(dataset, 5), dataset);
    for (let seq = 0; seq < 32; seq++) {
      const moved = drift(asset, seq);
      assert.ok(Math.abs(moved.lat - asset.lat) <= 0.04 + 1e-9);
      assert.ok(Math.abs(moved.lon - asset.lon) <= 0.04 + 1e-9);
    }
    assert.deepEqual(drift(asset, 3), { ...asset, lat: asset.lat, lon: asset.lon });
  });

  it("drift stays within valid lat/lon at the poles and antimeridian", () => {
    const [edge] = assetFixes([ds({ id: "e", bbox: [179.99, 89.99, 179.99, 89.99] })]);
    for (let seq = 0; seq < 32; seq++) {
      const moved = drift(edge, seq);
      assert.ok(moved.lat <= 90 && moved.lat >= -90);
      assert.ok(moved.lon <= 180 && moved.lon >= -180);
    }
    assert.equal(drift(edge, 7).lon, -179.97);
  });

  it("SSE frames round-trip and malformed frames are rejected", () => {
    const tick: AssetTick = { id: "asset_a", datasetId: "a", lat: 1.5, lon: -2, at: "2026-12-10T00:00:00.000Z", seq: 7 };
    const frame = encodeSse(tick);
    assert.ok(frame.startsWith("event: asset\n") && frame.endsWith("\n\n"));
    assert.deepEqual(decodeSse(frame), tick);
    assert.equal(decodeSse("event: asset\n\n"), null);
    assert.equal(decodeSse("data: {not json"), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":"1","lon":2,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1,"lon":2,"seq":1}')?.at, "");
    // 1e999 parses to Infinity in JSON; a non-finite coordinate or seq is a malformed tick.
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1e999,"lon":2,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1,"lon":-1e999,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1,"lon":2,"seq":1e999}'), null);
    // Finite but outside WGS84 range is also malformed.
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":90.5,"lon":2,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1,"lon":-180.5,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":-90,"lon":180,"seq":1}')?.lat, -90);
  });

  it("feed ticks drift from the listing, never accumulate, and stop cleanly", async () => {
    const feed = createPreviewFeed([ds({ id: "a" })], 5);
    const start = feed.snapshot()[0];
    const ticks: AssetTick[] = [];
    const off = feed.subscribe((t) => ticks.push(t));
    feed.start();
    feed.start(); // idempotent: one timer
    await new Promise((r) => setTimeout(r, 120));
    feed.stop();
    off();
    const count = ticks.length;
    assert.ok(count >= 3, `expected ticks, got ${count}`);
    assert.deepEqual(ticks.map((t) => t.seq), ticks.map((_, i) => i + 1), "one timer, sequential seq");
    for (const t of ticks) assert.ok(Math.abs(t.lat - start.lat) <= 0.04 + 1e-9);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ticks.length, count, "no ticks after stop");
  });

  it("a throwing subscriber does not starve the others or kill the feed", async () => {
    const feed = createPreviewFeed([ds({ id: "a" })], 5);
    const seen: number[] = [];
    feed.subscribe(() => {
      throw new Error("boom");
    });
    feed.subscribe((tick) => seen.push(tick.seq));
    feed.start();
    const deadline = Date.now() + 2000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    feed.stop();
    assert.ok(seen.length >= 2, `expected ticks to keep flowing, got ${seen.length}`);
  });

  it("a feed with no moving assets emits nothing", async () => {
    const feed = createPreviewFeed([ds({ modality: "aggregate" } as Partial<Dataset>)], 5);
    let n = 0;
    feed.subscribe(() => n++);
    feed.start();
    await new Promise((r) => setTimeout(r, 40));
    feed.stop();
    assert.equal(n, 0);
  });
});
