import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXCHANGE_POLICIES, MASK, PolicyEngine, validatePolicySet, type Principal } from "./policy.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyValidationError } from "./types.ts";

const registry = seedExchangeOntology();
const engine = new PolicyEngine(registry, EXCHANGE_POLICIES);
const trader: Principal = { id: "t", roles: ["trader"], attributes: { account_id: "a1" } };
const ops: Principal = { id: "o", roles: ["ops"] };
const nobody: Principal = { id: "n", roles: [] };

describe("policy validation", () => {
  it("accepts the default exchange policies", () => {
    assert.deepEqual(validatePolicySet(registry, EXCHANGE_POLICIES), []);
  });

  it("reports unknown types, empty roles, unknown properties and bad bindings", () => {
    const issues = validatePolicySet(registry, {
      objects: [
        { objectType: "Nope", roles: ["x"] },
        { objectType: "Order", roles: [] },
        { objectType: "Order", roles: ["x"], rows: [{ property: "ghost", attribute: "" }], unmask: ["ghost"] },
        { objectType: "Order", roles: ["x"], rows: [{ property: "__proto__", attribute: "a" }] },
      ],
    });
    assert.equal(issues.length, 6);
    assert.throws(() => new PolicyEngine(registry, { objects: [{ objectType: "Nope", roles: ["x"] }] }), OntologyValidationError);
  });
});

describe("PolicyEngine", () => {
  it("denies by default for principals without matching roles", () => {
    assert.equal(engine.canAccessType(nobody, "Order").allowed, false);
    assert.equal(engine.canAccessType(trader, "LedgerEntry").allowed, false);
    assert.equal(engine.canAccessType(ops, "LedgerEntry").allowed, true);
  });

  it("limits trader rows by attribute binding", () => {
    assert.equal(engine.canReadRow(trader, "Order", { account_id: "a1" }).allowed, true);
    assert.equal(engine.canReadRow(trader, "Order", { account_id: "a2" }).allowed, false);
    const noAttr: Principal = { id: "t2", roles: ["trader"] };
    assert.equal(engine.canReadRow(noAttr, "Order", { account_id: undefined as never }).allowed, false);
    const inherited: Principal = { id: "t3", roles: ["trader"], attributes: Object.create({ account_id: "a1" }) };
    assert.equal(engine.canReadRow(inherited, "Order", { account_id: "a1" }).allowed, false);
  });

  it("masks sensitive columns unless unmasked", () => {
    const acct = { account_id: "a1", email: "x@y.z" };
    assert.equal(engine.redact(trader, "Account", acct).email, "x@y.z");
    assert.equal(engine.redact({ id: "ag", roles: ["agent"] }, "Account", acct).email, MASK);
    assert.equal(engine.isMasked({ id: "ag", roles: ["agent"] }, "Account", "email"), true);
    assert.equal(engine.isMasked(ops, "Account", "email"), false);
    assert.equal(engine.isMasked(ops, "Account", "__proto__"), false);
  });

  it("readable filters rows and masks in one step; snapshot is a copy", () => {
    const rows = [
      { account_id: "a1", email: "a" },
      { account_id: "a2", email: "b" },
    ];
    assert.deepEqual(engine.readable(trader, "Account", rows), [rows[0]]);
    const snap = engine.snapshot();
    snap.objects[0].roles = [];
    assert.notDeepEqual(engine.snapshot().objects[0].roles, []);
  });
});

describe("policy engine isolation", () => {
  it("snapshot is a deep copy and readable() returns nothing for a role-less principal", () => {
    const snap = engine.snapshot();
    (snap.objects as unknown[]).length = 0;
    assert.ok(engine.snapshot().objects.length > 0);
    assert.deepEqual(engine.readable(nobody, "Order", [{ id: "o1", account_id: "a1" }]), []);
    assert.equal(engine.canAccessType(nobody, "Order").allowed, false);
  });
});
