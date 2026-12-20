import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeMetric } from "./metrics.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

const fixedClock = () => new Date("2026-12-20T11:00:00.000Z");

function seeded() {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: fixedClock }));
  return { registry, store: new OntologyStore(registry, { now: fixedClock }) };
}

function account(id: string, extra: Record<string, unknown> = {}) {
  return {
    account_id: id,
    display_name: `Acct ${id}`,
    tier: "retail",
    status: "active",
    created_at: "2026-12-01T00:00:00Z",
    ...extra,
  };
}

function trade(id: string, extra: Record<string, unknown> = {}) {
  return {
    trade_id: id,
    asset_symbol: "CDAT",
    account_id: "a1",
    side: "buy",
    price_cents: 1000,
    quantity: 2,
    realized_pnl_cents: 0,
    fee_cents: 5,
    executed_at: "2026-12-20T10:00:00Z",
    ...extra,
  };
}

function order(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    order_id: id,
    account_id: "a1",
    asset_symbol: "CDAT",
    side: "buy",
    order_type: "limit",
    quantity: 1,
    filled_quantity: 0,
    limit_price_cents: 1000,
    status,
    placed_at: "2026-12-20T09:00:00Z",
    ...extra,
  };
}

describe("ontology registry: object types", () => {
  it("registers a valid object type at schema version 1", () => {
    const reg = new OntologyRegistry({ now: fixedClock });
    const def = reg.registerObjectType({
      id: "Account",
      displayName: "Account",
      primaryKey: "id",
      properties: { id: "string", balance: "number" },
    });
    assert.equal(def.schemaVersion, 1);
    assert.deepEqual(reg.getObjectType("Account")?.properties.balance, { type: "number" });
    assert.deepEqual(reg.getHistory("Account"), [
      { kind: "object_type", id: "Account", version: 1, change: "registered", at: "2026-12-20T11:00:00.000Z" },
    ]);
  });

  it("treats inherited names as new properties on update (must be optional)", () => {
    const reg = new OntologyRegistry({ now: fixedClock });
    reg.registerObjectType({ id: "Acct", displayName: "Acct", primaryKey: "id", properties: { id: "string" } });
    assert.throws(
      () =>
        reg.updateObjectType("Acct", {
          id: "Acct",
          displayName: "Acct",
          primaryKey: "id",
          properties: { id: "string", toString: { type: "string", required: true } },
        }),
      (e: unknown) => e instanceof OntologyValidationError && e.issues.some((i) => i.includes('new property "toString" must be optional')),
    );
    const next = reg.updateObjectType("Acct", {
      id: "Acct",
      displayName: "Acct",
      primaryKey: "id",
      properties: { id: "string", toString: "string" },
    });
    assert.equal(next.schemaVersion, 2);
  });

  it("rejects invalid definitions with every issue listed", () => {
    const reg = new OntologyRegistry();
    assert.throws(
      () => reg.registerObjectType({ id: "", displayName: "Account", primaryKey: "id", properties: { id: "string" } }),
      OntologyValidationError,
    );
    try {
      reg.registerObjectType({
        id: "bad id",
        displayName: "",
        primaryKey: "missing",
        properties: { flag: { type: "boolean", enum: ["x"] } },
      });
      assert.fail("expected throw");
    } catch (err) {
      assert.ok(err instanceof OntologyValidationError);
      assert.ok(err.issues.some((i) => i.includes("PascalCase")));
      assert.ok(err.issues.some((i) => i.includes("displayName")));
      assert.ok(err.issues.some((i) => i.includes("primaryKey")));
      assert.ok(err.issues.some((i) => i.includes("enum")));
    }
    assert.throws(
      () => reg.registerObjectType({ id: "Blob", displayName: "Blob", primaryKey: "b", properties: { b: "json" } }),
      /primaryKey must be a string or integer/,
    );
  });

  it("rejects duplicate registration", () => {
    const reg = new OntologyRegistry();
    reg.registerObjectType({ id: "Asset", displayName: "Asset", primaryKey: "s", properties: { s: "string" } });
    assert.throws(
      () => reg.registerObjectType({ id: "Asset", displayName: "Asset", primaryKey: "s", properties: { s: "string" } }),
      /already exists/,
    );
  });

  it("bumps the version on additive changes and refuses breaking ones", () => {
    const { registry } = seeded();
    const before = registry.getObjectType("Asset")!;
    const next = registry.updateObjectType("Asset", {
      ...before,
      properties: { ...before.properties, isin: { type: "string" } },
    });
    assert.equal(next.schemaVersion, 2);
    assert.equal(registry.getHistory("Asset").at(-1)?.detail, "added isin");

    const removed = { ...next.properties };
    delete removed.name;
    assert.throws(() => registry.updateObjectType("Asset", { ...next, properties: removed }), /cannot be removed/);
    assert.throws(
      () =>
        registry.updateObjectType("Asset", {
          ...next,
          properties: { ...next.properties, listed: { type: "string" } },
        }),
      /cannot change type/,
    );
    assert.throws(
      () =>
        registry.updateObjectType("Asset", {
          ...next,
          properties: { ...next.properties, lot: { type: "integer", required: true } },
        }),
      /must be optional/,
    );
    assert.throws(() => registry.updateObjectType("Asset", { ...next, primaryKey: "name" }), /primaryKey cannot change/);
    assert.equal(registry.getObjectType("Asset")?.schemaVersion, 2, "failed updates do not bump");
  });

  it("deprecation is recorded, hides the type and blocks new writes", () => {
    const { registry, store } = seeded();
    const dep = registry.deprecateObjectType("Asset", "replaced by Instrument");
    assert.equal(dep.schemaVersion, 2);
    assert.equal(dep.deprecated?.reason, "replaced by Instrument");
    assert.ok(!registry.listObjectTypes().some((t) => t.id === "Asset"));
    assert.ok(registry.listObjectTypes({ includeDeprecated: true }).some((t) => t.id === "Asset"));
    assert.throws(
      () => store.upsert("Asset", { symbol: "X", name: "X", asset_class: "compute", tick_size_cents: 1, listed: true }),
      /deprecated/,
    );
    assert.throws(() => registry.deprecateObjectType("Asset", " "), /reason is required/);
  });

  it("returns defensive copies", () => {
    const { registry } = seeded();
    const t = registry.getObjectType("Order")!;
    t.properties.status = { type: "boolean" };
    assert.equal(registry.getObjectType("Order")?.properties.status.type, "string");
  });
});

describe("ontology registry: link types", () => {
  it("rejects links to unknown types and bad cardinality", () => {
    const { registry } = seeded();
    assert.throws(
      () =>
        registry.registerLinkType({
          id: "holds",
          displayName: "holds",
          sourceType: "Account",
          targetType: "Nope",
          cardinality: "1:N",
          directional: true,
        }),
      /unknown targetType/,
    );
    assert.throws(
      () =>
        registry.registerLinkType({
          id: "holds",
          displayName: "holds",
          sourceType: "Account",
          targetType: "Asset",
          cardinality: "2:N" as never,
          directional: true,
        }),
      /cardinality/,
    );
    assert.equal(registry.listLinkTypes("Order").length, 2);
  });

  it("enforces source/target types and cardinality on link writes", () => {
    const { store } = seeded();
    store.upsert("Account", account("a1"));
    store.upsert("Account", account("a2"));
    store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100, held_cents: 0 });
    store.upsert("Wallet", { wallet_id: "w2", asset_symbol: "USD", balance_cents: 0, held_cents: 0 });

    // 1:N — one account, many wallets; each wallet one owner.
    store.link("owns", "a1", "w1");
    store.link("owns", "a1", "w2");
    assert.throws(() => store.link("owns", "a2", "w1"), /already has a Account/);
    assert.throws(() => store.link("owns", "a1", "w1"), /already exists/);
    assert.throws(() => store.link("owns", "w1", "a1"), /not found/);

    // N:1 — each order placed by exactly one account.
    store.upsert("Order", order("o1", "open"));
    store.link("placed_by", "o1", "a1");
    assert.throws(() => store.link("placed_by", "o1", "a2"), /already has a Account/);

    // N:M — a trade fills two orders, an order is filled by many trades.
    store.upsert("Order", order("o2", "filled", { side: "sell" }));
    store.upsert("Trade", trade("t1"));
    store.upsert("Trade", trade("t2"));
    store.link("fills", "t1", "o1");
    store.link("fills", "t1", "o2");
    store.link("fills", "t2", "o1");
    assert.equal(store.listLinks("fills").length, 3);

    assert.ok(store.unlink("fills", "t2", "o1"));
    assert.equal(store.listLinks("fills").length, 2);
    assert.ok(store.delete("Order", "o1"));
    assert.deepEqual(
      store.listLinks().map((l) => `${l.linkType}:${l.source}>${l.target}`),
      ["owns:a1>w1", "owns:a1>w2", "fills:t1>o2"],
    );
  });
});

describe("ontology store: write validation", () => {
  it("rejects objects that violate the schema", () => {
    const { store } = seeded();
    assert.throws(() => store.upsert("Account", account("a1", { tier: "vip" })), /must be one of/);
    assert.throws(() => store.upsert("Account", account("a1", { created_at: "yesterday" })), /ISO-8601/);
    assert.throws(() => store.upsert("Account", account("a1", { nickname: "x" })), /unknown property/);
    assert.throws(() => store.upsert("Trade", trade("t1", { price_cents: 10.5 })), /safe integer/);
    assert.throws(() => store.upsert("Trade", trade("t1", { quantity: Number.NaN })), /finite number/);
    const missing: Record<string, unknown> = account("a1");
    delete missing.display_name;
    assert.throws(() => store.upsert("Account", missing), /"display_name" is required/);
    assert.throws(() => store.upsert("Nope", {}), /Unknown object type/);
    assert.equal(store.list("Account").length, 0);
  });

  it("upserts by primary key and filters lists", () => {
    const { store } = seeded();
    store.upsert("Account", account("b"));
    store.upsert("Account", account("a", { tier: "professional" }));
    store.upsert("Account", account("b", { status: "suspended" }));
    assert.deepEqual(store.list("Account").map((a) => a.account_id), ["a", "b"]);
    assert.equal(store.get("Account", "b")?.status, "suspended");
    assert.deepEqual(
      store.list("Account", [{ property: "tier", op: "eq", value: "professional" }]).map((a) => a.account_id),
      ["a"],
    );
  });
});

describe("ontology metrics", () => {
  it("seeds the governed exchange metrics", () => {
    const { registry } = seeded();
    assert.deepEqual(registry.listMetrics().map((m) => m.id), ["volume", "realised_pnl", "open_order_count"]);
    assert.deepEqual(registry.listMetrics("Order").map((m) => m.id), ["open_order_count"]);
  });

  it("allows exactly one canonical definition per computation", () => {
    const { registry } = seeded();
    assert.throws(
      () =>
        registry.registerMetric({
          id: "notional",
          displayName: "Notional",
          description: "Same thing as volume under another name",
          objectType: "Trade",
          aggregation: "sum",
          measure: { multiply: ["price_cents", "quantity"] },
        }),
      /already governed as metric "volume"/,
    );
    assert.throws(
      () =>
        registry.registerMetric({
          id: "volume",
          displayName: "Volume",
          description: "dup",
          objectType: "Trade",
          aggregation: "count",
        }),
      /already exists/,
    );
  });

  it("validates metric definitions", () => {
    const { registry } = seeded();
    const base = { displayName: "x", description: "x", objectType: "Trade" } as const;
    assert.throws(() => registry.registerMetric({ ...base, id: "a", aggregation: "sum" }), /need a measure/);
    assert.throws(
      () => registry.registerMetric({ ...base, id: "b", aggregation: "sum", measure: "asset_symbol" }),
      /must be numeric/,
    );
    assert.throws(
      () => registry.registerMetric({ ...base, id: "c", aggregation: "count", measure: "fee_cents" }),
      /take no measure/,
    );
    assert.throws(
      () =>
        registry.registerMetric({
          ...base,
          id: "d",
          aggregation: "count",
          filter: [{ property: "colour", op: "eq", value: 1 }],
        }),
      /filter property "colour"/,
    );
    assert.throws(() => registry.registerMetric({ ...base, id: "e", description: "", aggregation: "count" }), /description/);
    const fees = registry.registerMetric({ ...base, id: "fees", aggregation: "sum", measure: "fee_cents" });
    assert.equal(fees.id, "fees");
  });

  it("computes volume, realised P&L and open orders, with group-by", () => {
    const { store } = seeded();
    store.upsert("Trade", trade("t1", { price_cents: 1000, quantity: 2, realized_pnl_cents: 150 }));
    store.upsert("Trade", trade("t2", { price_cents: 500, quantity: 3, realized_pnl_cents: -40, account_id: "a2" }));
    store.upsert("Trade", trade("t3", { asset_symbol: "GPU", price_cents: 200, quantity: 1, realized_pnl_cents: 10 }));
    store.upsert("Order", order("o1", "open"));
    store.upsert("Order", order("o2", "partially_filled", { account_id: "a2" }));
    store.upsert("Order", order("o3", "filled"));
    store.upsert("Order", order("o4", "cancelled"));

    assert.deepEqual(computeMetric(store, "volume").rows, [{ group: {}, value: 3700, count: 3 }]);
    assert.equal(computeMetric(store, "volume").unit, "cents");
    assert.deepEqual(computeMetric(store, "realised_pnl", { groupBy: ["account_id"] }).rows, [
      { group: { account_id: "a1" }, value: 160, count: 2 },
      { group: { account_id: "a2" }, value: -40, count: 1 },
    ]);
    assert.deepEqual(
      computeMetric(store, "volume", { filter: [{ property: "asset_symbol", op: "eq", value: "GPU" }] }).rows,
      [{ group: {}, value: 200, count: 1 }],
    );
    assert.deepEqual(computeMetric(store, "open_order_count").rows, [{ group: {}, value: 2, count: 2 }]);
    // Callers can narrow but not widen the governed filter.
    assert.deepEqual(
      computeMetric(store, "open_order_count", { filter: [{ property: "status", op: "eq", value: "filled" }] }).rows,
      [{ group: {}, value: 0, count: 0 }],
    );
    assert.throws(() => computeMetric(store, "volume", { groupBy: ["nope"] }), /groupBy property "nope"/);
    assert.throws(() => computeMetric(store, "missing"), /Unknown metric/);
    assert.throws(() => computeMetric(store, "volume", { groupBy: ["toString"] }), /groupBy property "toString"/);
  });
});

describe("ontology snapshots", () => {
  it("round-trips registry and store through JSON with re-validation", () => {
    const { registry, store } = seeded();
    store.upsert("Account", account("a1"));
    store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100, held_cents: 0 });
    store.link("owns", "a1", "w1");

    const regJson = JSON.parse(JSON.stringify(registry.snapshot()));
    const storeJson = JSON.parse(JSON.stringify(store.snapshot()));
    const reg2 = OntologyRegistry.fromSnapshot(regJson, { now: fixedClock });
    const store2 = OntologyStore.fromSnapshot(reg2, storeJson, { now: fixedClock });
    assert.deepEqual(reg2.snapshot(), registry.snapshot());
    assert.deepEqual(store2.snapshot(), store.snapshot());

    storeJson.objects.Wallet.w1.balance_cents = "lots";
    assert.throws(() => OntologyStore.fromSnapshot(reg2, storeJson), /Corrupt snapshot Wallet/);
  });
});
