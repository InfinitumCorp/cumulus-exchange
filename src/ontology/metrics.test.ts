import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupAndAggregate, measureProperties } from "./metrics.ts";
import type { MetricDefinition, OntologyObject } from "./types.ts";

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
