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

  it("SSE frames round-trip and malformed frames are rejected", () => {
    const tick: AssetTick = { id: "asset_a", datasetId: "a", lat: 1.5, lon: -2, at: "2026-12-10T00:00:00.000Z", seq: 7 };
    const frame = encodeSse(tick);
    assert.ok(frame.startsWith("event: asset\n") && frame.endsWith("\n\n"));
    assert.deepEqual(decodeSse(frame), tick);
    assert.equal(decodeSse("event: asset\n\n"), null);
    assert.equal(decodeSse("data: {not json"), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":"1","lon":2,"seq":1}'), null);
    assert.equal(decodeSse('data: {"id":"x","datasetId":"a","lat":1,"lon":2,"seq":1}')?.at, "");
  });

  it("feed ticks drift from the listing, never accumulate, and stop cleanly", async () => {
    const feed = createPreviewFeed([ds({ id: "a" })], 5);
    const start = feed.snapshot()[0];
    const ticks: AssetTick[] = [];
    const off = feed.subscribe((t) => ticks.push(t));
    feed.start();
    feed.start(); // idempotent: one timer
    // Wait for the ticks, not a fixed 120 ms: a loaded machine can fire a 5 ms timer only twice in 120 ms.
    for (const deadline = Date.now() + 2000; ticks.length < 3 && Date.now() < deadline; ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    feed.stop();
    off();
    const count = ticks.length;
    assert.ok(count >= 3, `expected ticks, got ${count}`);
    assert.deepEqual(ticks.map((t) => t.seq), ticks.map((_, i) => i + 1), "one timer, sequential seq");
    for (const t of ticks) assert.ok(Math.abs(t.lat - start.lat) <= 0.04 + 1e-9);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ticks.length, count, "no ticks after stop");
  });

  it("a throwing subscriber does not stop the others from getting ticks", async () => {
    const feed = createPreviewFeed([ds({ id: "a" })], 5);
    const originalError = console.error;
    console.error = () => {};
    let n = 0;
    feed.subscribe(() => {
      throw new Error("map removed");
    });
    feed.subscribe(() => n++);
    try {
      feed.start();
      // Wait for the ticks, not a fixed 60 ms: a loaded machine can fire a 5 ms timer only once in 60 ms.
      for (const deadline = Date.now() + 2000; n < 2 && Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      feed.stop();
    } finally {
      console.error = originalError;
    }
    assert.ok(n >= 2, `later subscriber starved: ${n}`);
  });

  it("every moving asset gets a tick, not only the first", async () => {
    const feed = createPreviewFeed([ds({ id: "a" }), ds({ id: "b", region: "iad" })], 5);
    const ids = new Set<string>();
    feed.subscribe((t) => ids.add(t.datasetId));
    feed.start();
    await new Promise((r) => setTimeout(r, 40));
    feed.stop();
    assert.deepEqual([...ids].sort(), ["a", "b"]);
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
