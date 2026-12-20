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
