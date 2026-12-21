import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PolicyEngine } from "./policy.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { validateObjectInstance } from "./validation.ts";

describe("inherited Object.prototype names are not schema properties", () => {
  const registry = seedExchangeOntology(new OntologyRegistry());
  const account = registry.getObjectType("Account")!;

  it("rejects instances carrying prototype-named keys", () => {
    const issues = validateObjectInstance(account, JSON.parse('{"account_id":"a1","constructor":1,"toString":2}'));
    assert.ok(issues.some((i) => i.includes('"constructor"')));
    assert.ok(issues.some((i) => i.includes('"toString"')));
  });

  it("rejects policy rules binding prototype-named properties", () => {
    assert.throws(
      () =>
        new PolicyEngine(registry, {
          objects: [
            {
              objectType: "Account",
              roles: ["trader"],
              rows: [{ property: "constructor", attribute: "x" }],
              unmask: ["toString"],
            },
          ],
        }),
      /unknown row property "constructor"[\s\S]*unknown unmask column "toString"/,
    );
  });
});
