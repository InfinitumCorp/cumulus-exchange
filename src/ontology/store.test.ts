import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { matchesPredicate, OntologyStore } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

const clock = () => new Date("2026-12-20T00:00:00.000Z");

function newStore() {
  return new OntologyStore(seedExchangeOntology(new OntologyRegistry({ now: clock })), { now: clock });
}

const account = (id: string) => ({
  account_id: id,
  display_name: `Acct ${id}`,
  tier: "retail",
  status: "active",
  created_at: "2026-12-01T00:00:00Z",
});
const wallet = (id: string) => ({ wallet_id: id, asset_symbol: "USD", balance_cents: 1, held_cents: 0 });

describe("matchesPredicate", () => {
  const o = { n: 5, s: "Hello", z: null };
  it("handles comparison operators and null safety", () => {
    assert.equal(matchesPredicate(o, { property: "n", op: "gt", value: 4 }), true);
    assert.equal(matchesPredicate(o, { property: "n", op: "lt", value: 4 }), false);
    assert.equal(matchesPredicate(o, { property: "z", op: "gte", value: -1 }), false);
    assert.equal(matchesPredicate(o, { property: "missing", op: "lte", value: 1 }), false);
    assert.equal(matchesPredicate(o, { property: "n", op: "in", value: [1, 5] }), true);
    assert.equal(matchesPredicate(o, { property: "s", op: "contains", value: "ELL" }), true);
    assert.equal(matchesPredicate(o, { property: "n", op: "contains", value: "5" }), false);
  });
});

describe("OntologyStore", () => {
  it("validates writes and isolates stored copies", () => {
    const s = newStore();
    assert.throws(() => s.upsert("Nope", {}), OntologyValidationError);
    assert.throws(() => s.upsert("Account", { account_id: "a" }), OntologyValidationError);
    const returned = s.upsert("Account", account("a1"));
    returned.display_name = "mutated";
    assert.equal(s.get("Account", "a1")?.display_name, "Acct a1");
  });

  it("lists in primary-key order with filters", () => {
    const s = newStore();
    s.upsert("Account", account("b"));
    s.upsert("Account", account("a"));
    assert.deepEqual(s.list("Account").map((o) => o.account_id), ["a", "b"]);
    assert.deepEqual(s.list("Account", [{ property: "account_id", op: "eq", value: "b" }]).length, 1);
    assert.deepEqual(s.list("Wallet"), []);
    assert.throws(() => s.list("Nope"), OntologyValidationError);
  });

  it("enforces link existence, duplicates and cardinality", () => {
    const s = newStore();
    s.upsert("Account", account("a1"));
    s.upsert("Account", account("a2"));
    s.upsert("Wallet", wallet("w1"));
    s.upsert("Wallet", wallet("w2"));
    assert.throws(() => s.link("owns", "a1", "missing"), /Invalid link owns/);
    s.link("owns", "a1", "w1");
    s.link("owns", "a1", "w2"); // 1:N — one owner, many wallets
    assert.throws(() => s.link("owns", "a1", "w1"), OntologyValidationError); // duplicate
    assert.throws(() => s.link("owns", "a2", "w1"), OntologyValidationError); // wallet already owned
    assert.throws(() => s.link("nope", "a1", "w1"), OntologyValidationError);
    assert.equal(s.listLinks("owns").length, 2);
  });

  it("delete cascades to links; unlink reports whether anything was removed", () => {
    const s = newStore();
    s.upsert("Account", account("a1"));
    s.upsert("Wallet", wallet("w1"));
    s.link("owns", "a1", "w1");
    assert.equal(s.unlink("owns", "a1", "zzz"), false);
    assert.equal(s.delete("Wallet", "w1"), true);
    assert.equal(s.delete("Wallet", "w1"), false);
    assert.deepEqual(s.listLinks(), []);
  });

  it("round-trips snapshots, preserving link timestamps, and rejects corrupt ones", () => {
    const s = newStore();
    s.upsert("Account", account("a1"));
    s.upsert("Wallet", wallet("w1"));
    s.link("owns", "a1", "w1");
    const snap = s.snapshot();
    snap.links[0].createdAt = "2020-01-01T00:00:00.000Z";
    const restored = OntologyStore.fromSnapshot(s.registry, snap, { now: clock });
    assert.equal(restored.listLinks()[0].createdAt, "2020-01-01T00:00:00.000Z");
    assert.equal(restored.get("Wallet", "w1")?.wallet_id, "w1");

    const bad = s.snapshot();
    bad.objects.Wallet = { wrongkey: wallet("w1") };
    assert.throws(() => OntologyStore.fromSnapshot(s.registry, bad), /Corrupt snapshot/);
  });
});
