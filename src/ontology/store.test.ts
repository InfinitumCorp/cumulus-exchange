import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { matchesPredicate, OntologyStore } from "./store.ts";
import { OntologyValidationError, type OntologyObject } from "./types.ts";

const clock = () => new Date("2026-12-20T11:00:00.000Z");

function fresh() {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: clock }));
  return new OntologyStore(registry, { now: clock });
}

const account = (id: string): OntologyObject => ({
  account_id: id,
  display_name: `Acct ${id}`,
  tier: "retail",
  status: "active",
  created_at: "2026-12-01T00:00:00Z",
});

const wallet = (id: string): OntologyObject => ({
  wallet_id: id,
  asset_symbol: "USD",
  balance_cents: 100,
  held_cents: 0,
});

describe("matchesPredicate", () => {
  const o = { n: 5, s: "Hello", z: null } as unknown as OntologyObject;
  it("handles comparison, in, and contains operators", () => {
    assert.ok(matchesPredicate(o, { property: "n", op: "gte", value: 5 }));
    assert.ok(!matchesPredicate(o, { property: "n", op: "gt", value: 5 }));
    assert.ok(matchesPredicate(o, { property: "n", op: "in", value: [1, 5] }));
    assert.ok(matchesPredicate(o, { property: "s", op: "contains", value: "ELL" }));
    assert.ok(!matchesPredicate(o, { property: "n", op: "contains", value: "5" }));
  });
  it("never matches ordering ops against null or missing values", () => {
    assert.ok(!matchesPredicate(o, { property: "z", op: "lt", value: 10 }));
    assert.ok(!matchesPredicate(o, { property: "missing", op: "lte", value: 10 }));
  });
});

describe("OntologyStore", () => {
  it("rejects unknown types and invalid objects", () => {
    const s = fresh();
    assert.throws(() => s.upsert("Nope", {}), OntologyValidationError);
    assert.throws(() => s.upsert("Account", { account_id: "a" }), OntologyValidationError);
    assert.throws(() => s.list("Nope"), OntologyValidationError);
  });

  it("isolates stored state from caller mutation and sorts by primary key", () => {
    const s = fresh();
    const b = account("b");
    s.upsert("Account", b);
    s.upsert("Account", account("a"));
    b.display_name = "mutated";
    assert.equal(s.get("Account", "b")?.display_name, "Acct b");
    const got = s.get("Account", "a")!;
    got.display_name = "x";
    assert.equal(s.get("Account", "a")?.display_name, "Acct a");
    assert.deepEqual(s.list("Account").map((o) => o.account_id), ["a", "b"]);
    assert.deepEqual(s.list("Account", [{ property: "account_id", op: "eq", value: "b" }]).length, 1);
  });

  it("enforces link endpoints, duplicates, and cardinality", () => {
    const s = fresh();
    s.upsert("Account", account("a1"));
    s.upsert("Account", account("a2"));
    s.upsert("Wallet", wallet("w1"));
    assert.throws(() => s.link("owns", "a1", "missing"), OntologyValidationError);
    assert.throws(() => s.link("nope", "a1", "w1"), OntologyValidationError);
    const l = s.link("owns", "a1", "w1");
    assert.equal(l.createdAt, "2026-12-20T11:00:00.000Z");
    assert.throws(() => s.link("owns", "a1", "w1"), /Invalid link/);
    // 1:N — a wallet has at most one owner.
    assert.throws(() => s.link("owns", "a2", "w1"), OntologyValidationError);
  });

  it("delete cascades to touching links; unlink reports whether it removed", () => {
    const s = fresh();
    s.upsert("Account", account("a1"));
    s.upsert("Wallet", wallet("w1"));
    s.link("owns", "a1", "w1");
    assert.equal(s.unlink("owns", "a1", "zzz"), false);
    assert.equal(s.delete("Wallet", "w1"), true);
    assert.equal(s.delete("Wallet", "w1"), false);
    assert.deepEqual(s.listLinks(), []);
  });

  it("round-trips through a snapshot and rejects corrupt ones", () => {
    const s = fresh();
    s.upsert("Account", account("a1"));
    s.upsert("Wallet", wallet("w1"));
    s.link("owns", "a1", "w1");
    const snap = JSON.parse(JSON.stringify(s.snapshot()));
    const restored = OntologyStore.fromSnapshot(s.registry, snap, { now: () => new Date("2030-01-01") });
    assert.deepEqual(restored.snapshot(), s.snapshot());

    const bad = structuredClone(snap);
    bad.objects.Account = { wrongkey: bad.objects.Account.a1 };
    assert.throws(() => OntologyStore.fromSnapshot(s.registry, bad), /Corrupt snapshot/);
    const dangling = structuredClone(snap);
    dangling.objects.Wallet = {};
    assert.throws(() => OntologyStore.fromSnapshot(s.registry, dangling), OntologyValidationError);
  });
  it("returns defensive copies from get, list and upsert", () => {
    const s = fresh();
    const out = s.upsert("Account", account("a1"));
    out.display_name = "mutated";
    s.get("Account", "a1")!.display_name = "mutated";
    s.list("Account")[0]!.display_name = "mutated";
    assert.equal(s.get("Account", "a1")!.display_name, "Acct a1");
  });

  it("delete cascades to links; unlink reports whether anything was removed", () => {
    const s = fresh();
    s.upsert("Account", account("a1"));
    s.upsert("Wallet", wallet("w1"));
    s.link("owns", "a1", "w1");
    assert.equal(s.unlink("owns", "a1", "nope"), false);
    assert.equal(s.delete("Wallet", "w1"), true);
    assert.equal(s.delete("Wallet", "w1"), false);
    s.upsert("Wallet", wallet("w1"));
    assert.equal(s.unlink("owns", "a1", "w1"), false);
    assert.doesNotThrow(() => s.link("owns", "a1", "w1"));
  });
});
