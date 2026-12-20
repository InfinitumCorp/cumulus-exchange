import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXCHANGE_POLICIES, MASK, PolicyEngine, validatePolicySet, type Principal } from "./policy.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyValidationError } from "./types.ts";

const registry = seedExchangeOntology();
const engine = new PolicyEngine(registry, EXCHANGE_POLICIES);
const alice: Principal = { id: "alice", roles: ["trader"], attributes: { account_id: "a1" } };
const noAttr: Principal = { id: "bob", roles: ["trader"] };
const ops: Principal = { id: "ops", roles: ["ops"] };
const guest: Principal = { id: "guest", roles: ["guest"] };

describe("validatePolicySet", () => {
  it("accepts the default exchange policies", () => {
    assert.deepEqual(validatePolicySet(registry, EXCHANGE_POLICIES), []);
  });

  it("reports unknown types, columns, empty roles and missing attributes", () => {
    const issues = validatePolicySet(registry, {
      objects: [
        { objectType: "Nope", roles: ["x"] },
        { objectType: "Account", roles: [], rows: [{ property: "bogus", attribute: "" }], unmask: ["ghost"] },
      ],
    });
    assert.equal(issues.length, 5);
    assert.throws(
      () => new PolicyEngine(registry, { objects: [{ objectType: "Nope", roles: ["x"] }] }),
      OntologyValidationError,
    );
  });

  it("rejects a malformed set", () => {
    assert.equal(validatePolicySet(registry, {} as never).length, 1);
  });
});

describe("PolicyEngine", () => {
  it("denies by default for unknown roles", () => {
    assert.equal(engine.canAccessType(guest, "Asset").allowed, false);
    assert.equal(engine.canReadRow(guest, "Asset", {}).allowed, false);
    assert.equal(engine.canAccessType(alice, "Wallet").allowed, false);
  });

  it("limits trader rows by attribute binding and fails closed without the attribute", () => {
    assert.equal(engine.canReadRow(alice, "Order", { account_id: "a1" }).allowed, true);
    assert.equal(engine.canReadRow(alice, "Order", { account_id: "a2" }).allowed, false);
    assert.equal(engine.canReadRow(noAttr, "Order", { account_id: undefined }).allowed, false);
  });

  it("masks sensitive columns unless unmasked", () => {
    const row = { account_id: "a1", email: "a@x.io" };
    assert.equal(engine.redact(ops, "Account", row).email, "a@x.io");
    assert.equal(engine.redact(alice, "Account", row).email, "a@x.io");
    const agentView = engine.redact({ id: "ag", roles: ["agent"] }, "Account", row);
    assert.equal(agentView.email, MASK);
    assert.equal(row.email, "a@x.io", "input not mutated");
    assert.equal(engine.isMasked({ id: "ag", roles: ["agent"] }, "Account", "email"), true);
    assert.equal(engine.isMasked(ops, "Account", "email"), false);
    assert.equal(engine.isMasked(ops, "Account", "account_id"), false);
  });

  it("readable filters rows and masks in one step", () => {
    const rows = [
      { account_id: "a1", email: "a@x.io" },
      { account_id: "a2", email: "b@x.io" },
    ];
    assert.deepEqual(engine.readable(alice, "Account", rows), [rows[0]]);
    assert.equal(engine.readable(guest, "Account", rows).length, 0);
  });

  it("snapshot is a defensive copy", () => {
    const snap = engine.snapshot();
    (snap.objects as { roles: string[] }[])[0].roles.push("evil");
    assert.equal(engine.canAccessType({ id: "e", roles: ["evil"] }, "Asset").allowed, false);
  });
});
