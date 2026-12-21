import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXCHANGE_POLICIES, PolicyEngine } from "./policy.ts";
import { OntologyQueryEngine } from "./query.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { validateMetricShape, validateObjectInstance } from "./validation.ts";
import type { ObjectTypeDefinition } from "./types.ts";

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

describe("schema evolution ignores inherited prototype names", () => {
  it("treats a new property named like an Object.prototype member as added", () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const before = registry.getObjectType("Account")!;
    const next = registry.updateObjectType("Account", {
      ...before,
      properties: { ...before.properties, constructor: { type: "string" as const } },
    });
    assert.ok(Object.hasOwn(next.properties, "constructor"));
    assert.equal(registry.getHistory("Account").at(-1)?.detail, "added constructor");
  });

  it("reports a removed property as removed even if its name is on the prototype", () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const before = registry.getObjectType("Account")!;
    const withProto = registry.updateObjectType("Account", {
      ...before,
      properties: { ...before.properties, toString: { type: "string" as const } },
    });
    const props: ObjectTypeDefinition["properties"] = { ...withProto.properties };
    Reflect.deleteProperty(props, "toString");
    assert.throws(
      () => registry.updateObjectType("Account", { ...withProto, properties: props }),
      /property "toString" cannot be removed/,
    );
  });
});

describe("metric measures ignore inherited prototype names", () => {
  it("rejects a measure named like an Object.prototype member", () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const issues = validateMetricShape(
      { id: "bad_metric", description: "d", objectType: "Account", aggregation: "count_distinct", measure: "constructor" } as never,
      (id) => registry.getObjectType(id),
    );
    assert.ok(issues.some((i) => i.includes('measure property "constructor" not on Account')));
  });
});

describe("query engine rejects inherited prototype names as properties", () => {
  const ops = { id: "ops-1", roles: ["ops"] };
  const engine = () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const store = new OntologyStore(registry);
    return new OntologyQueryEngine(store, new PolicyEngine(registry, EXCHANGE_POLICIES));
  };

  it("search rejects prototype-named filter and orderBy properties", () => {
    const q = engine();
    assert.throws(
      () => q.search(ops, { objectType: "Order", filter: [{ property: "constructor", op: "eq", value: 1 }] }),
      /filter property "constructor" not on Order/,
    );
    assert.throws(
      () => q.search(ops, { objectType: "Order", orderBy: { property: "toString" } }),
      /orderBy property "toString" not on Order/,
    );
  });

  it("aggregate rejects prototype-named groupBy properties", () => {
    assert.throws(
      () => engine().aggregate(ops, { metric: "volume", groupBy: ["hasOwnProperty"] }),
      /groupBy property "hasOwnProperty" not on Trade/,
    );
  });
});

describe("instance reads and masking only see own properties", () => {
  const registry = new OntologyRegistry();
  registry.registerObjectType({
    id: "Probe",
    displayName: "Probe",
    description: "Prototype-named property fixture.",
    primaryKey: "probe_id",
    properties: {
      probe_id: { type: "string", required: true },
      constructor: { type: "string" as const, required: true, sensitive: true },
    },
  });
  const probe = registry.getObjectType("Probe")!;

  it("reports a missing required prototype-named property instead of reading the inherited one", () => {
    const issues = validateObjectInstance(probe, { probe_id: "p1" });
    assert.deepEqual(issues, ['"constructor" is required']);
  });

  it("redact does not inject a mask for an absent prototype-named sensitive property", () => {
    const out = new PolicyEngine(registry, { objects: [] }).redact({ id: "u", roles: [] }, "Probe", { probe_id: "p1" });
    assert.ok(!Object.hasOwn(out, "constructor"));
  });
});

describe("registry rejects a __proto__ property instead of dropping it", () => {
  it("fails validation for an own __proto__ key in properties", () => {
    const registry = new OntologyRegistry();
    const properties = JSON.parse('{"id":"string","__proto__":{"type":"string"}}');
    assert.throws(
      () => registry.registerObjectType({ id: "Widget", displayName: "Widget", primaryKey: "id", properties }),
      /property "__proto__" must be snake_case or camelCase/,
    );
  });
});

describe("store snapshots keep prototype-named primary keys", () => {
  it("round-trips an object whose primary key is __proto__", () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const store = new OntologyStore(registry);
    store.upsert("Account", JSON.parse('{"account_id":"__proto__","display_name":"P","tier":"retail","status":"active","created_at":"2026-01-01T00:00:00Z"}'));
    const snap = JSON.parse(JSON.stringify(store.snapshot()));
    const restored = OntologyStore.fromSnapshot(registry, snap);
    assert.equal(restored.get("Account", "__proto__")?.account_id, "__proto__");
    assert.equal(restored.list("Account").length, 1);
  });
});

describe("row bindings read principal attributes as own properties", () => {
  it("denies a principal lacking a prototype-named binding attribute", () => {
    const registry = seedExchangeOntology(new OntologyRegistry());
    const engine = new PolicyEngine(registry, {
      objects: [{ objectType: "Account", roles: ["trader"], rows: [{ property: "account_id", attribute: "constructor" }] }],
    });
    const row = { account_id: "a1" };
    assert.equal(engine.canReadRow({ id: "u", roles: ["trader"], attributes: {} }, "Account", row).allowed, false);
    const own = JSON.parse('{"constructor":"a1"}');
    assert.equal(engine.canReadRow({ id: "u", roles: ["trader"], attributes: own }, "Account", row).allowed, true);
  });
});

describe("actions registered without a parameters map", () => {
  it("executes with empty params instead of throwing", async () => {
    const { ActionRegistry } = await import("./actions.ts");
    const registry = seedExchangeOntology(new OntologyRegistry());
    const store = new OntologyStore(registry);
    const actions = new ActionRegistry(store, new PolicyEngine(registry, EXCHANGE_POLICIES));
    actions.register({
      id: "noop_action",
      displayName: "Noop",
      description: "",
      objectType: "Account",
      planRoles: ["ops"],
      commitRoles: ["ops"],
      preconditions: [],
      plan: () => ({ issues: [], changes: [] }),
    } as never);
    const out = actions.execute({ id: "o", roles: ["ops"] }, "noop_action", {});
    assert.equal(out.status, "planned");
    const bad = actions.execute({ id: "o", roles: ["ops"] }, "noop_action", JSON.parse('{"constructor":1}'));
    assert.equal(bad.status, "invalid");
  });
});
