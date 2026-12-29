import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupAndAggregate, measureProperties } from "./metrics.ts";
import type { MetricDefinition, OntologyObject } from "./types.ts";

const def = (over: Record<string, unknown>): MetricDefinition =>
  ({ id: "m", displayName: "m", objectType: "Order", aggregation: "sum", ...over }) as MetricDefinition;

const objs = [
  { id: "1", side: "buy", qty: 2, price: 10 },
  { id: "2", side: "buy", qty: 3, price: 5 },
  { id: "3", side: "sell", qty: 1, price: 7 },
  { id: "4", side: "sell", qty: null, price: "x" },
] as unknown as OntologyObject[];

describe("groupAndAggregate", () => {
  it("returns a single zero row for empty ungrouped input", () => {
    assert.deepEqual(groupAndAggregate(def({ measure: "qty" }), [], []), [{ group: {}, value: 0, count: 0 }]);
    assert.deepEqual(groupAndAggregate(def({ measure: "qty", aggregation: "avg" }), [], []), [
      { group: {}, value: null, count: 0 },
    ]);
  });

  it("returns no rows for empty grouped input", () => {
    assert.deepEqual(groupAndAggregate(def({ measure: "qty" }), [], ["side"]), []);
  });

  it("groups, sorts deterministically, and sums ignoring non-numbers", () => {
    const rows = groupAndAggregate(def({ measure: "qty" }), objs, ["side"]);
    assert.deepEqual(rows, [
      { group: { side: "buy" }, value: 5, count: 2 },
      { group: { side: "sell" }, value: 1, count: 2 },
    ]);
  });

  it("supports multiply measures and skips non-numeric operands", () => {
    const rows = groupAndAggregate(def({ measure: { multiply: ["qty", "price"] } }), objs, ["side"]);
    assert.equal(rows[0]!.value, 35);
    assert.equal(rows[1]!.value, 7);
  });

  it("computes count, count_distinct, avg, min, max", () => {
    assert.equal(groupAndAggregate(def({ aggregation: "count" }), objs, [])[0]!.value, 4);
    assert.equal(groupAndAggregate(def({ aggregation: "count_distinct", measure: "side" }), objs, [])[0]!.value, 2);
    assert.equal(groupAndAggregate(def({ aggregation: "avg", measure: "qty" }), objs, [])[0]!.value, 2);
    assert.equal(groupAndAggregate(def({ aggregation: "min", measure: "qty" }), objs, [])[0]!.value, 1);
    assert.equal(groupAndAggregate(def({ aggregation: "max", measure: "qty" }), objs, [])[0]!.value, 3);
  });

  it("groups by multiple properties with deterministic ordering", () => {
    const rows = groupAndAggregate(def({ aggregation: "count" }), objs, ["side", "qty"]);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.count), [1, 1, 1, 1]);
    const again = groupAndAggregate(def({ aggregation: "count" }), [...objs].reverse(), ["side", "qty"]);
    assert.deepEqual(again, rows);
  });

  it("buckets missing group values under null", () => {
    const rows = groupAndAggregate(def({ aggregation: "count" }), [{ id: "1" }] as unknown as OntologyObject[], ["side"]);
    assert.deepEqual(rows, [{ group: { side: null }, value: 1, count: 1 }]);
  });
});

describe("groupAndAggregate large groups", () => {
  it("computes min/max over groups too large to spread into Math.min/max", () => {
    const big = Array.from({ length: 300_000 }, (_, i) => ({ id: String(i), qty: i - 5 })) as unknown as OntologyObject[];
    assert.equal(groupAndAggregate(def({ aggregation: "min", measure: "qty" }), big, [])[0]!.value, -5);
    assert.equal(groupAndAggregate(def({ aggregation: "max", measure: "qty" }), big, [])[0]!.value, 299_994);
  });
});

describe("measureProperties", () => {
  it("lists properties a measure reads", () => {
    assert.deepEqual(measureProperties(def({})), []);
    assert.deepEqual(measureProperties(def({ measure: "qty" })), ["qty"]);
    assert.deepEqual(measureProperties(def({ measure: { multiply: ["qty", "price"] } })), ["qty", "price"]);
  });
});

describe("computeMetric validation", () => {
  it("rejects unknown metrics and unknown groupBy properties", async () => {
    const [{ computeMetric }, { OntologyStore }, { OntologyRegistry }, { seedExchangeOntology }, { OntologyValidationError }] =
      await Promise.all([
        import("./metrics.ts"),
        import("./store.ts"),
        import("./registry.ts"),
        import("./seed.ts"),
        import("./types.ts"),
      ]);
    const store = new OntologyStore(seedExchangeOntology(new OntologyRegistry()));
    assert.throws(() => computeMetric(store, "nope"), OntologyValidationError);
    assert.throws(() => computeMetric(store, "volume", { groupBy: ["not_a_property"] }), OntologyValidationError);
  });
});

describe("groupAndAggregate non-finite values", () => {
  const odd = [
    { id: "1", qty: Infinity },
    { id: "2", qty: NaN },
    { id: "3", qty: "7" },
  ] as unknown as OntologyObject[];

  it("ignores non-finite and non-numeric values; avg/min/max are null, sum is 0", () => {
    for (const aggregation of ["avg", "min", "max"]) {
      assert.equal(groupAndAggregate(def({ aggregation, measure: "qty" }), odd, [])[0]!.value, null);
    }
    assert.equal(groupAndAggregate(def({ aggregation: "sum", measure: "qty" }), odd, [])[0]!.value, 0);
  });

  it("keeps finite values when mixed with non-finite ones", () => {
    const mixed = [...odd, { id: "4", qty: 4 }, { id: "5", qty: 8 }] as unknown as OntologyObject[];
    assert.equal(groupAndAggregate(def({ aggregation: "avg", measure: "qty" }), mixed, [])[0]!.value, 6);
    assert.equal(groupAndAggregate(def({ aggregation: "max", measure: "qty" }), mixed, [])[0]!.value, 8);
  });
});
