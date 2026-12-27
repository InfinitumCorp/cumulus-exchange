import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionRegistry, CANCEL_ORDER, registerExchangeActions } from "./actions.ts";
import { AUDIT_GENESIS, AuditLog, type AuditEntry } from "./audit.ts";
import { EXCHANGE_POLICIES, MASK, PolicyEngine, type Principal } from "./policy.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

const clock = () => new Date("2026-12-20T13:40:00.000Z");
const alice: Principal = { id: "alice", roles: ["trader"], attributes: { account_id: "a1" } };
const bob: Principal = { id: "bob", roles: ["trader"], attributes: { account_id: "a2" } };
const ops: Principal = { id: "ops-1", roles: ["ops"] };
const agent: Principal = { id: "agent-1", roles: ["agent"] };
const nobody: Principal = { id: "guest", roles: ["guest"] };

function world() {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: clock }));
  const store = new OntologyStore(registry, { now: clock });
  for (const [id, status] of [["a1", "active"], ["a2", "active"], ["a3", "suspended"]] as const) {
    store.upsert("Account", {
      account_id: id,
      display_name: `Acct ${id}`,
      email: `${id}@example.test`,
      tier: "retail",
      status,
      created_at: "2026-12-01T00:00:00Z",
    });
  }
  store.upsert("Asset", { symbol: "USD", name: "US dollar", asset_class: "currency", tick_size_cents: 1, listed: true });
  store.upsert("Asset", { symbol: "GPU1H", name: "GPU hour", asset_class: "compute", tick_size_cents: 5, listed: true });
  store.upsert("Asset", { symbol: "OLD", name: "Delisted", asset_class: "storage", tick_size_cents: 1, listed: false });
  store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100_000, held_cents: 20_000 });
  store.upsert("Wallet", { wallet_id: "w2", asset_symbol: "GPU1H", balance_cents: 10, held_cents: 0 });
  store.link("owns", "a1", "w1");
  store.link("owns", "a1", "w2");
  const policies = new PolicyEngine(registry, EXCHANGE_POLICIES);
  const actions = registerExchangeActions(new ActionRegistry(store, policies, { now: clock }));
  return { registry, store, policies, actions };
}

const buy = {
  order_id: "o1",
  account_id: "a1",
  asset_symbol: "GPU1H",
  side: "buy",
  order_type: "limit",
  quantity: 10,
  limit_price_cents: 5000,
};

describe("ontology policies", () => {
  it("rejects policy sets referencing unknown types or columns", () => {
    const registry = seedExchangeOntology(new OntologyRegistry({ now: clock }));
    assert.throws(
      () => new PolicyEngine(registry, { objects: [{ objectType: "Nope", roles: ["x"] }] }),
      OntologyValidationError,
    );
    assert.throws(
      () =>
        new PolicyEngine(registry, {
          objects: [{ objectType: "Account", roles: ["x"], rows: [{ property: "nope", attribute: "a" }] }],
        }),
      /unknown row property/,
    );
  });

  it("filters rows by ABAC binding and masks sensitive columns", () => {
    const { store, policies } = world();
    const accounts = store.list("Account");
    const mine = policies.readable(alice, "Account", accounts);
    assert.deepEqual(mine.map((a) => a.account_id), ["a1"]);
    assert.equal(mine[0].email, "a1@example.test", "trader rule unmasks own email");
    const asAgent = policies.readable(agent, "Account", accounts);
    assert.equal(asAgent.length, 3);
    assert.ok(asAgent.every((a) => a.email === MASK), "agents never see email");
    const wallets = policies.readable(agent, "Wallet", store.list("Wallet"));
    assert.ok(wallets.every((w) => w.balance_cents === MASK && w.held_cents === MASK));
    assert.equal(policies.readable(ops, "Wallet", store.list("Wallet"))[0].balance_cents, 100_000);
  });

  it("denies by default when no rule grants a role", () => {
    const { policies, store } = world();
    assert.equal(policies.canAccessType(nobody, "Account").allowed, false);
    assert.deepEqual(policies.readable(nobody, "Account", store.list("Account")), []);
    assert.equal(policies.canAccessType(alice, "LedgerEntry").allowed, false);
  });
});

describe("ontology actions", () => {
  it("exposes descriptors without the planner function", () => {
    const { actions } = world();
    const list = actions.list();
    assert.deepEqual(list.map((a) => a.id), ["cancel_order", "place_order"]);
    assert.equal(typeof (list[0] as unknown as { plan?: unknown }).plan, "undefined");
    assert.ok(list[1].preconditions.length > 3);
    assert.ok(JSON.stringify(list));
  });

  it("rejects malformed or duplicate action declarations", () => {
    const { actions } = world();
    assert.throws(() => actions.register(CANCEL_ORDER), /already exists/);
    assert.throws(
      () => actions.register({ ...CANCEL_ORDER, id: "Bad-Id", objectType: "Nope", commitRoles: ["root"] }),
      (e: unknown) =>
        e instanceof OntologyValidationError &&
        e.issues.some((i) => i.includes("snake_case")) &&
        e.issues.some((i) => i.includes("unknown object type")) &&
        e.issues.some((i) => i.includes("commit role")),
    );
  });

  it("dry-run is the default and returns the plan without writing", () => {
    const { actions, store } = world();
    const r = actions.execute(alice, "place_order", buy);
    assert.equal(r.status, "planned");
    assert.equal(r.dryRun, true);
    assert.match(r.planHash ?? "", /^[0-9a-f]{64}$/);
    assert.equal(r.changes.length, 2);
    assert.equal(r.changes[0].op, "upsert");
    assert.equal(store.get("Order", "o1"), undefined, "dry run must not write");
    assert.equal(store.listLinks("placed_by").length, 0);
  });

  it("commits only with the plan hash from a dry run", () => {
    const { actions, store } = world();
    const noHash = actions.execute(alice, "place_order", buy, { dryRun: false });
    assert.equal(noHash.status, "invalid");
    assert.match(noHash.issues[0], /confirmPlanHash/);
    const wrong = actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: "f".repeat(64) });
    assert.match(wrong.issues[0], /stale/);
    assert.equal(store.get("Order", "o1"), undefined);

    const plan = actions.execute(alice, "place_order", buy);
    const done = actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: plan.planHash });
    assert.equal(done.status, "applied");
    const order = store.get("Order", "o1");
    assert.equal(order?.status, "open");
    assert.equal(order?.filled_quantity, 0);
    assert.deepEqual(store.listLinks("placed_by").map((l) => [l.source, l.target]), [["o1", "a1"]]);
    const again = actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: plan.planHash });
    assert.equal(again.status, "invalid", "replaying a committed plan fails its preconditions");
  });

  it("rejects a stale plan when state changed after the dry run", () => {
    const { actions, store } = world();
    store.upsert("Order", {
      order_id: "o9",
      account_id: "a1",
      asset_symbol: "GPU1H",
      side: "sell",
      order_type: "market",
      quantity: 1,
      filled_quantity: 0,
      status: "open",
      placed_at: "2026-12-20T10:00:00Z",
    });
    const plan = actions.execute(alice, "cancel_order", { order_id: "o9" });
    assert.equal(plan.status, "planned");
    store.upsert("Order", { ...store.get("Order", "o9")!, filled_quantity: 0.5, status: "partially_filled" });
    const r = actions.execute(alice, "cancel_order", { order_id: "o9" }, { dryRun: false, confirmPlanHash: plan.planHash });
    assert.equal(r.status, "invalid");
    assert.match(r.issues[0], /stale/);
    assert.equal(store.get("Order", "o9")?.status, "partially_filled");
  });

  it("validates typed parameters", () => {
    const { actions } = world();
    const r = actions.execute(alice, "place_order", { ...buy, side: "hold", quantity: "ten", extra: 1 });
    assert.equal(r.status, "invalid");
    assert.ok(r.issues.some((i) => i.includes('"side"')));
    assert.ok(r.issues.some((i) => i.includes('"quantity"')));
    assert.ok(r.issues.some((i) => i.includes('unknown property "extra"')));
    const missing = actions.execute(alice, "cancel_order", {});
    assert.match(missing.issues[0], /"order_id" is required/);
    assert.equal(actions.execute(alice, "launch_rocket", {}).status, "invalid");
  });

  it("enforces pre-conditions", () => {
    const { actions } = world();
    const issuesOf = (p: Record<string, unknown>, who: Principal = ops) => actions.execute(who, "place_order", p).issues.join(" | ");
    assert.match(issuesOf({ ...buy, account_id: "a3" }), /suspended/);
    assert.match(issuesOf({ ...buy, asset_symbol: "OLD", limit_price_cents: 100 }), /not listed/);
    assert.match(issuesOf({ ...buy, asset_symbol: "USD" }), /settlement currency/);
    assert.match(issuesOf({ ...buy, limit_price_cents: 5003 }), /multiple of tick 5/);
    assert.match(issuesOf({ ...buy, quantity: 0 }), /quantity must be > 0/);
    assert.match(issuesOf({ ...buy, order_type: "market" }), /must not set limit_price_cents/);
    assert.match(issuesOf({ ...buy, quantity: 17 }), /insufficient USD: need 85000 cents, available 80000/);
    assert.match(issuesOf({ ...buy, account_id: "a2", side: "sell", order_type: "market", limit_price_cents: undefined }), /holds no GPU1H wallet/);
    assert.equal(actions.execute(alice, "place_order", { ...buy, quantity: 16 }).status, "planned");
  });

  it("denies by role and by row-level scope", () => {
    const { actions, store } = world();
    assert.equal(actions.execute(nobody, "place_order", buy).status, "denied");
    const agentPlan = actions.execute(agent, "place_order", buy);
    assert.equal(agentPlan.status, "planned", "agents may dry-run");
    const agentCommit = actions.execute(agent, "place_order", buy, { dryRun: false, confirmPlanHash: agentPlan.planHash });
    assert.equal(agentCommit.status, "denied", "agents may not commit");
    const crossAccount = actions.execute(bob, "place_order", buy);
    assert.equal(crossAccount.status, "denied");
    assert.match(crossAccount.issues[0], /outside bob's scope/);

    const plan = actions.execute(alice, "place_order", buy);
    actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: plan.planHash });
    assert.equal(actions.execute(bob, "cancel_order", { order_id: "o1" }).status, "denied");
    const opsPlan = actions.execute(ops, "cancel_order", { order_id: "o1" });
    const opsDone = actions.execute(ops, "cancel_order", { order_id: "o1" }, { dryRun: false, confirmPlanHash: opsPlan.planHash });
    assert.equal(opsDone.status, "applied");
    assert.equal(store.get("Order", "o1")?.status, "cancelled");
    assert.match(actions.execute(ops, "cancel_order", { order_id: "o1" }).issues[0], /is cancelled/);
  });
});

describe("ontology audit log", () => {
  it("records every invocation in a verifiable hash chain", () => {
    const { actions } = world();
    actions.execute(nobody, "place_order", buy);
    const plan = actions.execute(alice, "place_order", buy);
    actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: plan.planHash });
    const log = actions.audit.list();
    assert.deepEqual(log.map((e) => e.outcome), ["denied", "planned", "applied"]);
    assert.equal(log[0].prev, AUDIT_GENESIS);
    assert.equal(log[1].prev, log[0].hash);
    assert.equal(log[2].planHash, plan.planHash);
    assert.equal(log[2].at, "2026-12-20T13:40:00.000Z");
    assert.deepEqual(AuditLog.verify(log), { ok: true });
    assert.equal(actions.audit.head, log[2].hash);
  });

  it("entries are immutable and tampering is detected", () => {
    const { actions } = world();
    actions.execute(alice, "place_order", buy);
    actions.execute(alice, "cancel_order", { order_id: "nope" });
    const log = actions.audit.list();
    assert.throws(() => {
      (log[0] as { outcome: string }).outcome = "applied";
    }, TypeError);
    assert.throws(() => {
      (log[0].params as Record<string, unknown>).quantity = 1;
    }, TypeError);
    (log as AuditEntry[]).pop();
    assert.equal(actions.audit.list().length, 2, "list() hands out a copy");

    const snap = actions.audit.snapshot();
    snap[0].principal = "mallory";
    assert.deepEqual(AuditLog.verify(snap), { ok: false, seq: 0, reason: "hash mismatch" });
    assert.throws(() => AuditLog.fromSnapshot(snap), /Corrupt audit log/);
    const dropped = actions.audit.snapshot().slice(1);
    assert.equal(AuditLog.verify(dropped).ok, false);

    const restored = AuditLog.fromSnapshot(actions.audit.snapshot());
    restored.append({ at: clock().toISOString(), principal: "x", action: "y", outcome: "invalid", dryRun: true, params: {} });
    assert.deepEqual(AuditLog.verify(restored.list()), { ok: true });
    assert.equal(restored.list()[2].prev, actions.audit.head);
  });

  it("dry-runs leave the store untouched and keep the audit chain valid", () => {
    const { actions, store } = world();
    const before = JSON.stringify(store.list("Order"));
    for (let i = 0; i < 3; i++) assert.equal(actions.execute(alice, "place_order", buy).status, "planned");
    assert.equal(JSON.stringify(store.list("Order")), before);
    assert.equal(actions.audit.list().length, 3);
    assert.deepEqual(AuditLog.verify(actions.audit.list()), { ok: true });
  });
  it("cancel_order commits an open order and denies another account's cancel", () => {
    const { actions, store } = world();
    const plan = actions.execute(alice, "place_order", buy);
    actions.execute(alice, "place_order", buy, { dryRun: false, confirmPlanHash: plan.planHash });
    const denied = actions.execute(bob, "cancel_order", { order_id: "o1" });
    assert.notEqual(denied.status, "planned");
    assert.equal(store.get("Order", "o1")?.status, "open");
    const cp = actions.execute(alice, "cancel_order", { order_id: "o1" });
    assert.equal(cp.status, "planned");
    const done = actions.execute(alice, "cancel_order", { order_id: "o1" }, { dryRun: false, confirmPlanHash: cp.planHash });
    assert.equal(done.status, "applied");
    assert.equal(store.get("Order", "o1")?.status, "cancelled");
    assert.deepEqual(AuditLog.verify(actions.audit.list()), { ok: true });
  });

  it("identical dry runs yield the same plan hash and distinct audit entries", () => {
    const { actions } = world();
    const a = actions.execute(alice, "place_order", buy);
    const b = actions.execute(alice, "place_order", buy);
    assert.equal(a.planHash, b.planHash);
    assert.notEqual(a.audit.hash, b.audit.hash);
    assert.deepEqual(AuditLog.verify(actions.audit.list()), { ok: true });
  });
});
