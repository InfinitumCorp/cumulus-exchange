import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeMetric, groupAndAggregate, measureProperties } from "./metrics.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError, type MetricDefinition, type OntologyObject } from "./types.ts";

const def = (over: Partial<MetricDefinition>): MetricDefinition => ({
  id: "m",
  displayName: "m",
  description: "",
  objectType: "t",
  aggregation: "sum",
  measure: "x",
  ...over,
});
const objs = (rows: Record<string, unknown>[]) => rows as unknown as OntologyObject[];

describe("groupAndAggregate", () => {
  it("returns a single empty row when ungrouped and no objects", () => {
    assert.deepEqual(groupAndAggregate(def({}), [], []), [{ group: {}, value: 0, count: 0 }]);
    assert.equal(groupAndAggregate(def({ aggregation: "avg" }), [], [])[0]!.value, null);
  });

  it("groups, sorts deterministically and treats missing keys as null", () => {
    const rows = groupAndAggregate(def({}), objs([{ g: "b", x: 2 }, { g: "a", x: 1 }, { x: 5 }, { g: "a", x: 3 }]), ["g"]);
    assert.deepEqual(rows, [
      { group: { g: "a" }, value: 4, count: 2 },
      { group: { g: "b" }, value: 2, count: 1 },
      { group: { g: null }, value: 5, count: 1 },
    ]);
  });

  it("supports multiply measures, ignoring non-numeric operands", () => {
    const d = def({ measure: { multiply: ["p", "q"] } });
    assert.equal(groupAndAggregate(d, objs([{ p: 2, q: 3 }, { p: "x", q: 3 }]), [])[0]!.value, 6);
    assert.deepEqual(measureProperties(d), ["p", "q"]);
    assert.deepEqual(measureProperties(def({ aggregation: "count", measure: undefined })), []);
  });

  it("computes min/max/count_distinct and handles very large groups", () => {
    const data = objs([{ x: 3 }, { x: 1 }, { x: 3 }, { x: null }]);
    assert.equal(groupAndAggregate(def({ aggregation: "min" }), data, [])[0]!.value, 1);
    assert.equal(groupAndAggregate(def({ aggregation: "max" }), data, [])[0]!.value, 3);
    assert.equal(groupAndAggregate(def({ aggregation: "count_distinct" }), data, [])[0]!.value, 2);
    const big = objs(Array.from({ length: 300_000 }, (_, i) => ({ x: i })));
    assert.equal(groupAndAggregate(def({ aggregation: "max" }), big, [])[0]!.value, 299_999);
  });
});

describe("computeMetric rejection paths", () => {
  const clock = () => new Date("2026-12-20T00:00:00.000Z");
  const store = new OntologyStore(seedExchangeOntology(new OntologyRegistry({ now: clock })), { now: clock });

  it("rejects an unknown metric", () => {
    assert.throws(() => computeMetric(store, "nope"), OntologyValidationError);
  });

  it("rejects groupBy properties that are not on the metric's object type", () => {
    assert.throws(() => computeMetric(store, "volume", { groupBy: ["missing"] }), OntologyValidationError);
    // inherited Object.prototype names must not pass as properties
    assert.throws(() => computeMetric(store, "volume", { groupBy: ["constructor"] }), OntologyValidationError);
  });

  it("rejects filters on unknown properties and evaluates an empty store", () => {
    assert.throws(
      () => computeMetric(store, "volume", { filter: [{ property: "missing", op: "eq", value: 1 }] }),
      OntologyValidationError,
    );
    assert.deepEqual(computeMetric(store, "volume").rows, [{ group: {}, value: 0, count: 0 }]);
  });
});
