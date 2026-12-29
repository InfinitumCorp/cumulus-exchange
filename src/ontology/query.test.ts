import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { LineageGraph } from "./lineage.ts";
import { computeMetric } from "./metrics.ts";
import { OntologyFileStore } from "./persistence.ts";
import { EXCHANGE_POLICIES, MASK, PolicyEngine, type Principal } from "./policy.ts";
import { compareValues, LinkIndex, OntologyQueryEngine, QUERY_LIMITS, QueryDeniedError } from "./query.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

const clock = () => new Date("2026-12-20T14:40:00.000Z");
const alice: Principal = { id: "alice", roles: ["trader"], attributes: { account_id: "a1" } };
const ops: Principal = { id: "ops-1", roles: ["ops"] };
const agent: Principal = { id: "agent-1", roles: ["agent"] };
const guest: Principal = { id: "guest", roles: ["guest"] };

function order(id: string, account: string, status: string, side = "buy") {
  return {
    order_id: id,
    account_id: account,
    asset_symbol: "GPU1H",
    side,
    order_type: "limit",
    quantity: 10,
    filled_quantity: status === "filled" ? 10 : 0,
    limit_price_cents: 5000,
    status,
    placed_at: "2026-12-20T10:00:00Z",
  };
}

function trade(id: string, account: string, symbol: string, price: number, qty: number, pnl: number) {
  return {
    trade_id: id,
    asset_symbol: symbol,
    account_id: account,
    side: "buy",
    price_cents: price,
    quantity: qty,
    realized_pnl_cents: pnl,
    fee_cents: 10,
    executed_at: "2026-12-20T11:00:00Z",
  };
}

function populate(store: OntologyStore) {
  for (const id of ["a1", "a2"]) {
    store.upsert("Account", {
      account_id: id,
      display_name: `Acct ${id}`,
      email: `${id}@example.test`,
      tier: "retail",
      status: "active",
      created_at: "2026-12-01T00:00:00Z",
    });
  }
  store.upsert("Asset", { symbol: "GPU1H", name: "GPU hour", asset_class: "compute", tick_size_cents: 5, listed: true });
  store.upsert("Asset", { symbol: "USD", name: "US dollar", asset_class: "currency", tick_size_cents: 1, listed: true });
  store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100_000, held_cents: 0 });
  store.upsert("Wallet", { wallet_id: "w2", asset_symbol: "USD", balance_cents: 5_000, held_cents: 0 });
  store.link("owns", "a1", "w1");
  store.link("owns", "a2", "w2");
  store.upsert("Order", order("o1", "a1", "open"));
  store.upsert("Order", order("o2", "a1", "filled"));
  store.upsert("Order", order("o3", "a2", "filled", "sell"));
  store.upsert("Order", order("o4", "a2", "partially_filled", "sell"));
  for (const o of ["o1", "o2"]) store.link("placed_by", o, "a1");
  for (const o of ["o3", "o4"]) store.link("placed_by", o, "a2");
  store.upsert("Trade", trade("t1", "a1", "GPU1H", 5000, 10, 0));
  store.upsert("Trade", trade("t2", "a2", "GPU1H", 5000, 10, 1200));
  store.upsert("Trade", trade("t3", "a2", "USD", 100, 3, -50));
  store.link("fills", "t1", "o2");
  store.link("fills", "t1", "o3");
  store.link("fills", "t2", "o3");
  store.upsert("LedgerEntry", {
    entry_id: "L1",
    account_id: "a1",
    asset_symbol: "USD",
    amount_cents: 50_000,
    direction: "debit",
    entry_hash: "f".repeat(64),
    recorded_at: "2026-12-20T11:00:01Z",
  });
  store.link("records", "L1", "t1");
  return store;
}

function world() {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: clock }));
  const store = populate(new OntologyStore(registry, { now: clock }));
  const policies = new PolicyEngine(registry, EXCHANGE_POLICIES);
  return { registry, store, policies, q: new OntologyQueryEngine(store, policies) };
}

describe("ontology query engine: search", () => {
  it("filters, orders and paginates deterministically", () => {
    const { q } = world();
    const page1 = q.search(ops, {
      objectType: "Order",
      filter: [{ property: "asset_symbol", op: "eq", value: "GPU1H" }],
      orderBy: { property: "order_id", direction: "desc" },
      limit: 3,
    });
    assert.equal(page1.total, 4);
    assert.deepEqual(page1.objects.map((o) => o.order_id), ["o4", "o3", "o2"]);
    assert.equal(page1.nextOffset, 3);
    const page2 = q.search(ops, { objectType: "Order", orderBy: { property: "order_id", direction: "desc" }, limit: 3, offset: 3 });
    assert.deepEqual(page2.objects.map((o) => o.order_id), ["o1"]);
    assert.equal(page2.nextOffset, undefined);
    const open = q.search(ops, { objectType: "Order", filter: [{ property: "status", op: "in", value: ["open", "partially_filled"] }] });
    assert.deepEqual(open.objects.map((o) => o.order_id), ["o1", "o4"]);
  });

  it("rejects zero, negative, fractional and over-max limits", () => {
    const { q } = world();
    for (const limit of [0, -1, 1.5, QUERY_LIMITS.maxLimit + 1]) {
      assert.throws(() => q.search(ops, { objectType: "Order", limit }), OntologyValidationError);
    }
    assert.doesNotThrow(() => q.search(ops, { objectType: "Order", limit: QUERY_LIMITS.maxLimit }));
  });

  it("rejects negative and non-integer offsets", () => {
    const { q } = world();
    assert.throws(() => q.search(ops, { objectType: "Order", offset: -1 }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", offset: 0.5 }), OntologyValidationError);
  });

  it("returns an empty page with no nextOffset when offset is past the end", () => {
    const { q } = world();
    const past = q.search(ops, { objectType: "Order", offset: 100, limit: 5 });
    assert.equal(past.total, 4);
    assert.equal(past.offset, 100);
    assert.deepEqual(past.objects, []);
    assert.equal(past.nextOffset, undefined);
    const exact = q.search(ops, { objectType: "Order", offset: 4 });
    assert.deepEqual(exact.objects, []);
    assert.equal(exact.nextOffset, undefined);
  });

  it("applies row policies and column masking", () => {
    const { q } = world();
    const mine = q.search(alice, { objectType: "Order" });
    assert.deepEqual(mine.objects.map((o) => o.order_id), ["o1", "o2"]);
    assert.equal(mine.total, 2, "total must not leak out-of-scope rows");
    const accts = q.search(agent, { objectType: "Account" });
    assert.equal(accts.total, 2);
    assert.ok(accts.objects.every((a) => a.email === MASK));
    const wallets = q.search(ops, { objectType: "Wallet" });
    assert.equal(wallets.objects[0].balance_cents, 100_000);
  });

  it("denies unknown roles and refuses filters/ordering on masked columns", () => {
    const { q } = world();
    assert.throws(() => q.search(guest, { objectType: "Order" }), QueryDeniedError);
    assert.throws(() => q.search(agent, { objectType: "LedgerEntry" }), QueryDeniedError);
    assert.throws(
      () => q.search(agent, { objectType: "Wallet", filter: [{ property: "balance_cents", op: "gt", value: 50_000 }] }),
      (e: unknown) => e instanceof QueryDeniedError && /masked column Wallet\.balance_cents/.test(e.message),
    );
    assert.throws(
      () => q.search(agent, { objectType: "Wallet", orderBy: { property: "held_cents" } }),
      QueryDeniedError,
    );
    const ok = q.search(ops, { objectType: "Wallet", filter: [{ property: "balance_cents", op: "gt", value: 50_000 }] });
    assert.deepEqual(ok.objects.map((w) => w.wallet_id), ["w1"]);
  });

  it("validates query shape and limits", () => {
    const { q } = world();
    assert.throws(() => q.search(ops, { objectType: "Nope" }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", filter: [{ property: "nope", op: "eq", value: 1 }] }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", orderBy: { property: "nope" } }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", limit: QUERY_LIMITS.maxLimit + 1 }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", limit: 0 }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", offset: -1 }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", limit: 1.5 }), OntologyValidationError);
    assert.throws(() => q.search(ops, { objectType: "Order", offset: Number.NaN }), OntologyValidationError);
  });

  it("get() hides missing and out-of-scope objects identically", () => {
    const { q } = world();
    assert.equal(q.get(alice, { objectType: "Order", id: "o1" }).order_id, "o1");
    assert.throws(() => q.get(alice, { objectType: "Order", id: "o3" }), QueryDeniedError);
    let outOfScope = "";
    let missing = "";
    try {
      q.get(alice, { objectType: "Order", id: "o3" });
    } catch (e) {
      outOfScope = (e as Error).message.replace("o3", "X");
    }
    try {
      q.get(alice, { objectType: "Order", id: "o999" });
    } catch (e) {
      missing = (e as Error).message.replace("o999", "X");
    }
    assert.equal(outOfScope, missing);
  });
});

describe("ontology query engine: traversal", () => {
  it("indexes links in both directions, sorted", () => {
    const { store } = world();
    const idx = new LinkIndex(store);
    assert.deepEqual(
      idx.edges({ objectType: "Order", id: "o3" }).map((e) => `${e.linkType}:${e.direction}:${e.to.id}`),
      ["fills:in:t1", "fills:in:t2", "placed_by:out:a2"],
    );
  });

  it("sorts edges identically regardless of link insertion order", () => {
    const { store } = world();
    const links = store.listLinks();
    const a = new LinkIndex(store, links);
    const b = new LinkIndex(store, [...links].reverse());
    const ref = { objectType: "Order", id: "o3" };
    assert.deepEqual(a.edges(ref), b.edges(ref));
  });

  it("returns no edges for unknown objects and ignores links of unknown types", () => {
    const { store } = world();
    const idx = new LinkIndex(store, [{ linkType: "ghost", source: "x", target: "y" } as never]);
    assert.deepEqual(idx.edges({ objectType: "Order", id: "nope" }), []);
    assert.deepEqual(idx.edges({ objectType: "Account", id: "x" }), []);
  });

  it("returns neighbours respecting link direction and type filters", () => {
    const { q } = world();
    const a1 = { objectType: "Account", id: "a1" };
    assert.deepEqual(q.neighbours(ops, { from: a1 }).map((n) => n.ref.id), ["w1"], "default out direction");
    assert.deepEqual(
      q.neighbours(ops, { from: a1, direction: "in" }).map((n) => `${n.linkType}:${n.ref.id}`),
      ["placed_by:o1", "placed_by:o2"],
    );
    assert.deepEqual(
      q.neighbours(ops, { from: a1, direction: "both", linkTypes: ["owns"] }).map((n) => n.ref.id),
      ["w1"],
    );
    assert.equal(q.neighbours(ops, { from: a1, direction: "both", limit: 2 }).length, 2);
    assert.throws(() => q.neighbours(ops, { from: a1, linkTypes: ["nope"] }), OntologyValidationError);
  });

  it("rejects neighbour queries from a missing start object and bad limits", () => {
    const { q } = world();
    assert.throws(() => q.neighbours(ops, { from: { objectType: "Account", id: "nope" } }));
    assert.throws(() => q.neighbours(ops, { from: { objectType: "Account", id: "a1" }, limit: 0 }), OntologyValidationError);
  });

  it("hides neighbours outside the caller's row scope and masks their columns", () => {
    const { q } = world();
    const t1 = { objectType: "Trade", id: "t1" };
    assert.deepEqual(q.neighbours(alice, { from: t1 }).map((n) => n.ref.id), ["o2"]);
    assert.deepEqual(q.neighbours(ops, { from: t1 }).map((n) => n.ref.id), ["o2", "o3"]);
    const wallets = q.neighbours(agent, { from: { objectType: "Account", id: "a1" } });
    assert.equal(wallets[0].object.balance_cents, MASK);
    assert.throws(() => q.neighbours(alice, { from: { objectType: "Order", id: "o3" } }), QueryDeniedError);
  });

  it("finds multi-hop paths with depth limits, shortest first", () => {
    const { q } = world();
    const a1 = { objectType: "Account", id: "a1" };
    const a2 = { objectType: "Account", id: "a2" };
    assert.deepEqual(q.paths(ops, { from: a1, to: a2, maxDepth: 3 }).paths, []);
    const r = q.paths(ops, { from: a1, to: a2, maxDepth: 4 });
    assert.equal(r.truncated, false);
    assert.equal(r.paths.length, 1);
    assert.deepEqual(
      r.paths[0].steps.map((s) => `${s.linkType}:${s.direction}:${s.to.id}`),
      ["placed_by:in:o2", "fills:in:t1", "fills:out:o3", "placed_by:out:a2"],
    );
    // Ledger entry -> trade -> order -> account: 3 hops.
    const ledgerToA2 = q.paths(ops, { from: { objectType: "LedgerEntry", id: "L1" }, to: a2, maxDepth: 3 });
    assert.deepEqual(ledgerToA2.paths[0].steps.map((s) => s.to.id), ["t1", "o3", "a2"]);
    // Direction "out" cannot climb back from the account.
    assert.deepEqual(q.paths(ops, { from: a1, to: a2, maxDepth: 6, direction: "out" }).paths, []);
    assert.equal(q.paths(ops, { from: a1, to: a1 }).paths[0].steps.length, 0);
    assert.throws(() => q.paths(ops, { from: a1, to: a2, maxDepth: QUERY_LIMITS.maxDepth + 1 }), OntologyValidationError);
  });

  it("restricts paths to the requested link types", () => {
    const { q } = world();
    const a1 = { objectType: "Account", id: "a1" };
    const a2 = { objectType: "Account", id: "a2" };
    assert.deepEqual(q.paths(ops, { from: a1, to: a2, maxDepth: 4, linkTypes: ["owns"] }).paths, []);
    assert.equal(q.paths(ops, { from: a1, to: a2, maxDepth: 4, linkTypes: ["placed_by", "fills"] }).paths.length, 1);
  });

  it("truncates and reports when maxPaths caps the result", () => {
    const { q } = world();
    const o2 = { objectType: "Order", id: "o2" };
    const o3 = { objectType: "Order", id: "o3" };
    const all = q.paths(ops, { from: o2, to: o3, maxDepth: 4 });
    assert.ok(all.paths.length >= 1);
    const capped = q.paths(ops, { from: o2, to: o3, maxDepth: 4, maxPaths: 1 });
    assert.equal(capped.paths.length, 1);
    assert.deepEqual(capped.paths[0], all.paths[0]);
  });

  it("rejects non-positive depth and path limits", () => {
    const { q } = world();
    const a1 = { objectType: "Account", id: "a1" };
    const a2 = { objectType: "Account", id: "a2" };
    assert.throws(() => q.paths(ops, { from: a1, to: a2, maxDepth: 0 }), OntologyValidationError);
    assert.throws(() => q.paths(ops, { from: a1, to: a2, maxPaths: 0 }), OntologyValidationError);
  });

  it("rejects maxDepth above the cap and non-integer depth", () => {
    const { q } = world();
    const from = { objectType: "Account", id: "a1" };
    const to = { objectType: "Account", id: "a2" };
    assert.throws(() => q.paths(ops, { from, to, maxDepth: QUERY_LIMITS.maxDepth + 1 }), OntologyValidationError);
    assert.throws(() => q.paths(ops, { from, to, maxDepth: 1.5 }), OntologyValidationError);
  });

  it("returns only simple paths (no repeated objects) and rejects maxPaths above the cap", () => {
    const { q } = world();
    const from = { objectType: "Account", id: "a1" };
    const to = { objectType: "Account", id: "a2" };
    const r = q.paths(ops, { from, to, maxDepth: QUERY_LIMITS.maxDepth, maxPaths: QUERY_LIMITS.maxPaths });
    assert.ok(r.paths.length >= 1);
    for (const path of r.paths) {
      const ids = [`${from.objectType}:${from.id}`, ...path.steps.map((s) => `${s.to.objectType}:${s.to.id}`)];
      assert.equal(new Set(ids).size, ids.length);
    }
    assert.throws(() => q.paths(ops, { from, to, maxPaths: QUERY_LIMITS.maxPaths + 1 }), OntologyValidationError);
  });

  it("never routes paths through rows the caller cannot read", () => {
    const { q } = world();
    // alice can see t1 and o2 but not o3 (a2's order), so t1 -> o2 is the only hop.
    const r = q.paths(alice, { from: { objectType: "Trade", id: "t1" }, to: { objectType: "Order", id: "o1" }, maxDepth: 6 });
    assert.deepEqual(r.paths.map((p) => p.steps.map((s) => s.to.id)), [["o2", "a1", "o1"]]);
    assert.throws(
      () => q.paths(alice, { from: { objectType: "Account", id: "a1" }, to: { objectType: "Account", id: "a2" } }),
      QueryDeniedError,
    );
  });
});

describe("ontology query engine: governed aggregation", () => {
  it("matches the canonical metric for unscoped callers", () => {
    const { q, store } = world();
    const viaEngine = q.aggregate(ops, { metric: "volume", groupBy: ["asset_symbol"] });
    const canonical = computeMetric(store, "volume", { groupBy: ["asset_symbol"] });
    assert.deepEqual(viaEngine.rows, canonical.rows);
    assert.equal(viaEngine.unit, "cents");
    assert.deepEqual(
      viaEngine.rows.map((r) => [r.group.asset_symbol, r.value]),
      [["GPU1H", 100_000], ["USD", 300]],
    );
    assert.equal(viaEngine.scopedRows, 3);
    const open = q.aggregate(ops, { metric: "open_order_count", groupBy: ["account_id"] });
    assert.deepEqual(open.rows.map((r) => [r.group.account_id, r.value]), [["a1", 1], ["a2", 1]]);
  });

  it("scopes metrics to the caller's rows", () => {
    const { q } = world();
    const pnl = q.aggregate(alice, { metric: "realised_pnl" });
    assert.deepEqual(pnl.rows, [{ group: {}, value: 0, count: 1 }]);
    assert.equal(pnl.scopedRows, 1);
    const opsPnl = q.aggregate(ops, { metric: "realised_pnl", filter: [{ property: "asset_symbol", op: "eq", value: "GPU1H" }] });
    assert.equal(opsPnl.rows[0].value, 1200);
  });

  it("rejects bad metric queries and masked groupings", () => {
    const { q, registry } = world();
    assert.throws(() => q.aggregate(ops, { metric: "nope" }), OntologyValidationError);
    assert.throws(() => q.aggregate(ops, { metric: "volume", groupBy: ["nope"] }), OntologyValidationError);
    assert.throws(() => q.aggregate(ops, { metric: "volume", groupBy: ["asset_symbol", "asset_symbol"] }), OntologyValidationError);
    assert.throws(() => q.aggregate(guest, { metric: "volume" }), QueryDeniedError);
    registry.registerMetric({
      id: "total_balance",
      displayName: "Total balance",
      description: "Sum of wallet balances.",
      objectType: "Wallet",
      aggregation: "sum",
      measure: "balance_cents",
      unit: "cents",
    });
    assert.throws(() => q.aggregate(agent, { metric: "total_balance" }), QueryDeniedError);
    assert.equal(q.aggregate(ops, { metric: "total_balance" }).rows[0].value, 105_000);
  });
});

describe("ontology query engine: persistence round-trip", () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("answers identically after save/load through OntologyFileStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ontology-query-"));
    dirs.push(dir);
    const { registry, store, q } = world();
    const fs = new OntologyFileStore(join(dir, "ontology.json"), { now: clock });
    await fs.save({ registry, store, lineage: new LineageGraph({ now: clock }) });
    const loaded = await fs.load();
    assert.ok(loaded);
    const q2 = new OntologyQueryEngine(loaded.store, new PolicyEngine(loaded.registry, EXCHANGE_POLICIES));
    const a1 = { objectType: "Account", id: "a1" };
    const a2 = { objectType: "Account", id: "a2" };
    assert.deepEqual(q2.search(alice, { objectType: "Order" }), q.search(alice, { objectType: "Order" }));
    assert.deepEqual(q2.paths(ops, { from: a1, to: a2, maxDepth: 4 }), q.paths(ops, { from: a1, to: a2, maxDepth: 4 }));
    assert.deepEqual(
      q2.aggregate(ops, { metric: "volume", groupBy: ["asset_symbol"] }),
      q.aggregate(ops, { metric: "volume", groupBy: ["asset_symbol"] }),
    );
  });
});

describe("compareValues", () => {
  it("orders numbers consistently, including infinities and NaN, with nullish last", () => {
    const sorted = [NaN, null, 3, Infinity, -Infinity, 1, undefined, Infinity].sort(compareValues);
    assert.deepEqual(sorted, [-Infinity, 1, 3, Infinity, Infinity, NaN, null, undefined]);
    assert.equal(compareValues(Infinity, Infinity), 0);
    assert.equal(compareValues(NaN, NaN), 0);
  });

  it("orders strings lexicographically and falls back to string compare for mixed types", () => {
    assert.deepEqual(["b", "a", "c"].sort(compareValues), ["a", "b", "c"]);
    assert.equal(compareValues("a", "b"), -1);
    assert.equal(compareValues("b", "a"), 1);
    assert.equal(compareValues("10", 10), 0);
    assert.equal(compareValues(true, "true"), 0);
  });

  it("treats null and undefined as equal-ranked and sorts booleans false before true", () => {
    assert.equal(compareValues(null, undefined), 1);
    assert.equal(compareValues(undefined, null), 1);
    assert.equal(compareValues(null, 0), 1);
    assert.equal(compareValues(0, null), -1);
    assert.deepEqual([true, false, true].sort(compareValues), [false, true, true]);
  });

  it("falls back to string comparison for mixed types and is antisymmetric", () => {
    assert.equal(compareValues("a", "b"), -1);
    assert.equal(compareValues("b", "a"), 1);
    assert.equal(compareValues(10, "9"), -1);
    assert.equal(compareValues("9", 10), 1);
    assert.equal(compareValues(null, undefined), 1);
  });

  it("orders booleans as strings and treats identical values as equal", () => {
    assert.equal(compareValues(false, true), -1);
    assert.equal(compareValues(true, false), 1);
    assert.equal(compareValues(true, true), 0);
    assert.equal(compareValues("x", "x"), 0);
  });
});

describe("compareValues null handling", () => {
  it("sorts null and undefined after every concrete value and treats them as peers", () => {
    assert.equal(compareValues(null, "a"), 1);
    assert.equal(compareValues("a", undefined), -1);
    assert.equal(compareValues(null, 0), 1);
    assert.equal(compareValues(0, null), -1);
    assert.deepEqual([null, 2, undefined, 1].sort(compareValues).slice(0, 2), [1, 2]);
  });
});

describe("compareValues numeric edge cases", () => {
  it("treats -0 and 0 as equal and orders negatives before positives", () => {
    assert.equal(compareValues(-0, 0), 0);
    assert.equal(compareValues(-1, 0), -1);
    assert.equal(compareValues(2, 1), 1);
  });
});

describe("compareValues string edge cases", () => {
  it("orders the empty string before any non-empty string and is case-sensitive", () => {
    assert.equal(compareValues("", "a"), -1);
    assert.equal(compareValues("a", ""), 1);
    assert.equal(compareValues("", ""), 0);
    assert.equal(Math.sign(compareValues("A", "a")), -Math.sign(compareValues("a", "A")));
    assert.notEqual(compareValues("A", "a"), 0);
  });
});

describe("compareValues mixed number/string", () => {
  it("compares a number with a numeric string lexicographically via String()", () => {
    assert.equal(compareValues(10, "9"), -1);
    assert.equal(compareValues("9", 10), 1);
    assert.equal(compareValues(5, "5"), 0);
    assert.equal(compareValues(Number.NaN, "NaN"), 0);
  });
});

describe("compareValues empty string vs nullish", () => {
  it("ranks the empty string as a concrete value ahead of null and undefined", () => {
    assert.equal(compareValues("", null), -1);
    assert.equal(compareValues(undefined, ""), 1);
    assert.equal(compareValues("", ""), 0);
  });
});

describe("compareValues sort stability", () => {
  it("produces the same order for any permutation of a same-typed list", () => {
    const base = [3, -1, 0, 2.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 10];
    const sorted = [...base].sort(compareValues);
    for (let shift = 1; shift < base.length; shift++) {
      const rotated = [...base.slice(shift), ...base.slice(0, shift)].sort(compareValues);
      assert.deepEqual(rotated, sorted);
    }
    assert.deepEqual(sorted, [Number.NEGATIVE_INFINITY, -1, 0, 2.5, 3, 10, Number.POSITIVE_INFINITY]);
  });
});

describe("compareValues NaN handling", () => {
  it("treats NaN as equal to NaN and ranks it after every real number, including Infinity", () => {
    assert.equal(compareValues(Number.NaN, Number.NaN), 0);
    assert.equal(compareValues(Number.NaN, Number.POSITIVE_INFINITY), 1);
    assert.equal(compareValues(Number.POSITIVE_INFINITY, Number.NaN), -1);
    assert.equal(compareValues(Number.NaN, Number.NEGATIVE_INFINITY), 1);
    const sorted = [Number.NaN, 5, Number.POSITIVE_INFINITY, -2, Number.NaN].sort(compareValues);
    assert.deepEqual(sorted.slice(0, 3), [-2, 5, Number.POSITIVE_INFINITY]);
    assert.ok(Number.isNaN(sorted[3]) && Number.isNaN(sorted[4]));
  });
});
