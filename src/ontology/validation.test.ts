import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  validateLinkTypeShape,
  validateMetricShape,
  validateObjectInstance,
  validateObjectTypeShape,
  validatePredicates,
} from "./validation.ts";
import type { MetricDefinition, ObjectTypeDefinition } from "./types.ts";

const order: ObjectTypeDefinition = {
  id: "Order",
  displayName: "Order",
  primaryKey: "id",
  properties: {
    id: { type: "string" },
    qty: { type: "integer" },
    price: { type: "number" },
    side: { type: "string", enum: ["buy", "sell"] },
    placed_at: { type: "datetime" },
    meta: { type: "json" },
    live: { type: "boolean" },
  },
} as unknown as ObjectTypeDefinition;

describe("validateObjectTypeShape", () => {
  it("accepts a well-formed type", () => {
    assert.deepEqual(validateObjectTypeShape(order), []);
  });

  it("rejects bad id, missing props, unknown type, bad enum and bad primary key", () => {
    const issues = validateObjectTypeShape({
      id: "order",
      displayName: " ",
      primaryKey: "price",
      properties: {
        price: { type: "number" },
        Bad_Name: { type: "string" },
        weird: { type: "nope" },
        n: { type: "integer", enum: ["a"] },
      },
    } as unknown as ObjectTypeDefinition);
    assert.ok(issues.some((i) => i.includes("PascalCase")));
    assert.ok(issues.some((i) => i.includes("displayName")));
    assert.ok(issues.some((i) => i.includes("Bad_Name")));
    assert.ok(issues.some((i) => i.includes("unknown type")));
    assert.ok(issues.some((i) => i.includes("enum is only allowed")));
    assert.ok(issues.some((i) => i.includes("string or integer")));
  });

  it("does not treat inherited names as declared primary keys", () => {
    const issues = validateObjectTypeShape({ ...order, primaryKey: "toString" });
    assert.ok(issues.some((i) => i.includes("primaryKey must name")));
  });
});

describe("validateLinkTypeShape", () => {
  const has = (id: string) => id === "Order";
  it("accepts valid and flags invalid links", () => {
    const ok = { id: "order_self", displayName: "x", sourceType: "Order", targetType: "Order", cardinality: "1:N", directional: true };
    assert.deepEqual(validateLinkTypeShape(ok as never, has), []);
    const issues = validateLinkTypeShape(
      { ...ok, id: "Bad", sourceType: "Nope", cardinality: "2:2", directional: "y" } as never,
      has,
    );
    assert.equal(issues.length, 4);
  });
});

describe("validatePredicates", () => {
  it("flags unknown property, op and non-array in", () => {
    const issues = validatePredicates(order, [
      { property: "ghost", op: "eq", value: 1 },
      { property: "qty", op: "like", value: 1 },
      { property: "qty", op: "in", value: 1 },
    ] as never);
    assert.equal(issues.length, 3);
    assert.deepEqual(validatePredicates(order, undefined), []);
  });
});

describe("validateMetricShape", () => {
  const get = (id: string) => (id === "Order" ? order : undefined);
  const base: MetricDefinition = {
    id: "notional",
    description: "d",
    objectType: "Order",
    aggregation: "sum",
    measure: { multiply: ["qty", "price"] },
  } as unknown as MetricDefinition;

  it("accepts valid metrics", () => {
    assert.deepEqual(validateMetricShape(base, get), []);
    assert.deepEqual(validateMetricShape({ ...base, aggregation: "count", measure: undefined }, get), []);
  });

  it("flags measure problems", () => {
    assert.ok(validateMetricShape({ ...base, aggregation: "count" }, get).some((i) => i.includes("no measure")));
    assert.ok(validateMetricShape({ ...base, measure: undefined }, get).some((i) => i.includes("need a measure")));
    assert.ok(validateMetricShape({ ...base, measure: "side" }, get).some((i) => i.includes("numeric")));
    assert.deepEqual(validateMetricShape({ ...base, aggregation: "count_distinct", measure: "side" }, get), []);
    assert.ok(validateMetricShape({ ...base, measure: "constructor" }, get).some((i) => i.includes("not on Order")));
  });

  it("flags unknown or deprecated object types", () => {
    assert.ok(validateMetricShape({ ...base, objectType: "X" }, get).some((i) => i.includes("unknown objectType")));
    const dep = (id: string) => (id === "Order" ? { ...order, deprecated: true } : undefined);
    assert.ok(validateMetricShape(base, dep as never).some((i) => i.includes("deprecated")));
  });
});

describe("validateObjectInstance", () => {
  const good = { id: "o1", qty: 2, price: 1.5, side: "buy", placed_at: "2026-01-01T00:00:00Z", meta: { a: 1 }, live: true };

  it("accepts a valid instance", () => {
    assert.deepEqual(validateObjectInstance(order, good as never), []);
  });

  it("rejects non-objects and unknown/inherited keys", () => {
    assert.deepEqual(validateObjectInstance(order, [] as never), ["object must be a plain object"]);
    assert.deepEqual(validateObjectInstance(order, null as never), ["object must be a plain object"]);
    assert.ok(validateObjectInstance(order, { ...good, extra: 1 } as never).some((i) => i.includes("unknown property")));
  });

  it("requires the primary key and checks value types", () => {
    assert.ok(validateObjectInstance(order, { qty: 1 } as never).some((i) => i.includes('"id" is required')));
    const issues = validateObjectInstance(order, {
      id: "o",
      qty: 1.5,
      price: Infinity,
      side: "hold",
      placed_at: "2026-13-45",
      live: "yes",
    } as never);
    assert.equal(issues.length, 5);
  });

  it("rejects non-serialisable json (BigInt)", () => {
    assert.ok(validateObjectInstance(order, { ...good, meta: 1n } as never).some((i) => i.includes("JSON-serialisable")));
  });
});

describe("validateObjectTypeShape primary key and enum rules", () => {
  it("rejects boolean primary keys and enums on non-string properties", () => {
    const bad = {
      id: "Thing",
      displayName: "Thing",
      primaryKey: "live",
      properties: { live: { type: "boolean" }, qty: { type: "integer", enum: ["a"] } },
    } as unknown as ObjectTypeDefinition;
    const issues = validateObjectTypeShape(bad);
    assert.ok(issues.some((i) => i.includes("primaryKey must be a string or integer")));
    assert.ok(issues.some((i) => i.includes('"qty" enum')));
  });
});

describe("validateObjectInstance edge cases", () => {
  it("rejects non-object inputs and reports a missing primary key", () => {
    for (const bad of [null, [], "x", 3]) {
      assert.deepEqual(validateObjectInstance(order, bad as never), ["object must be a plain object"]);
    }
    const issues = validateObjectInstance(order, { qty: 1 } as never);
    assert.ok(issues.some((i) => i.includes('"id" is required')));
  });
});
