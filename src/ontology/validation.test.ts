import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateObjectInstance, validateObjectTypeShape, validatePredicates } from "./validation.ts";
import type { ObjectTypeDefinition, OntologyObject } from "./types.ts";

const type = {
  id: "Thing",
  displayName: "Thing",
  primaryKey: "id",
  properties: { id: { type: "string" }, n: { type: "number" } },
} as unknown as ObjectTypeDefinition;

describe("inherited property names are not declared properties", () => {
  it("rejects instance keys like constructor/toString", () => {
    const obj = { id: "a", constructor: "x" } as unknown as OntologyObject;
    assert.ok(validateObjectInstance(type, obj).some((i) => i.includes('unknown property "constructor"')));
  });

  it("rejects filters on inherited names", () => {
    const issues = validatePredicates(type, [{ property: "toString", op: "eq", value: 1 }]);
    assert.equal(issues.length, 1);
  });

  it("rejects an inherited primaryKey", () => {
    const def = { ...type, primaryKey: "constructor" } as ObjectTypeDefinition;
    assert.ok(validateObjectTypeShape(def).some((i) => i.includes("primaryKey")));
  });

  it("still accepts valid instances and filters", () => {
    assert.deepEqual(validateObjectInstance(type, { id: "a", n: 1 } as unknown as OntologyObject), []);
    assert.deepEqual(validatePredicates(type, [{ property: "n", op: "gt", value: 0 }]), []);
  });
});

import { validateLinkTypeShape, validateMetricShape } from "./validation.ts";
import type { LinkTypeDefinition, MetricDefinition } from "./types.ts";

const rich = {
  id: "Order",
  displayName: "Order",
  primaryKey: "id",
  properties: {
    id: { type: "string" },
    status: { type: "string", enum: ["open", "closed"] },
    qty: { type: "integer" },
    price: { type: "number" },
    placed_at: { type: "datetime" },
    meta: { type: "json" },
    ok: { type: "boolean" },
  },
} as unknown as ObjectTypeDefinition;

const inst = (o: Record<string, unknown>) => validateObjectInstance(rich, o as unknown as OntologyObject);

describe("validateObjectInstance value checks", () => {
  it("accepts a fully valid instance", () => {
    assert.deepEqual(
      inst({ id: "a", status: "open", qty: 2, price: 1.5, placed_at: "2026-01-01T10:00:00Z", ok: true, meta: { a: 1 } }),
      [],
    );
  });

  it("flags bad enum, non-finite number, unsafe integer, bad datetime, wrong boolean", () => {
    const issues = inst({
      id: "a",
      status: "bogus",
      price: Number.NaN,
      qty: 1.5,
      placed_at: "2026-13-45T99:00:00Z",
      ok: "yes",
    });
    for (const f of ["status", "price", "qty", "placed_at", "ok"]) {
      assert.ok(issues.some((i) => i.startsWith(`"${f}"`)), `missing issue for ${f}`);
    }
  });

  it("flags non-serialisable json and missing primary key", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    assert.ok(inst({ id: "a", meta: cyc }).some((i) => i.includes("JSON-serialisable")));
    assert.ok(inst({}).some((i) => i.includes('"id" is required')));
  });

  it("rejects non-object instances", () => {
    assert.deepEqual(validateObjectInstance(rich, [] as unknown as OntologyObject), ["object must be a plain object"]);
  });
});

describe("validateMetricShape", () => {
  const getType = (id: string) => (id === "Order" ? rich : undefined);
  const metric = (o: Partial<MetricDefinition>) =>
    ({ id: "total", description: "d", objectType: "Order", aggregation: "sum", measure: "price", ...o }) as MetricDefinition;

  it("accepts a valid metric", () => {
    assert.deepEqual(validateMetricShape(metric({}), getType), []);
  });

  it("rejects non-numeric measure, missing measure, count with measure, unknown type", () => {
    assert.ok(validateMetricShape(metric({ measure: "status" }), getType).some((i) => i.includes("numeric")));
    assert.ok(validateMetricShape(metric({ measure: undefined }), getType).some((i) => i.includes("need a measure")));
    assert.ok(validateMetricShape(metric({ aggregation: "count" }), getType).some((i) => i.includes("no measure")));
    assert.ok(validateMetricShape(metric({ objectType: "Nope" }), getType).some((i) => i.includes("unknown objectType")));
  });

  it("allows count_distinct on non-numeric property", () => {
    assert.deepEqual(validateMetricShape(metric({ aggregation: "count_distinct", measure: "status" }), getType), []);
  });
});

describe("validateLinkTypeShape", () => {
  const link = (o: Partial<LinkTypeDefinition>) =>
    ({ id: "placed_by", displayName: "x", sourceType: "Order", targetType: "Order", cardinality: "N:1", directional: true, ...o }) as LinkTypeDefinition;
  const has = (id: string) => id === "Order";

  it("accepts valid and rejects bad cardinality / unknown types / bad id", () => {
    assert.deepEqual(validateLinkTypeShape(link({}), has), []);
    assert.ok(validateLinkTypeShape(link({ cardinality: "2:2" as never }), has).length > 0);
    assert.ok(validateLinkTypeShape(link({ targetType: "X" }), has).some((i) => i.includes("targetType")));
    assert.ok(validateLinkTypeShape(link({ id: "BadId" }), has).some((i) => i.includes("snake_case")));
  });
});
