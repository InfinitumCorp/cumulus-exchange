import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OntologyRegistry } from "./registry.ts";
import { OPEN_ORDER_STATUSES, ORDER_STATUSES, seedExchangeOntology } from "./seed.ts";

describe("seedExchangeOntology", () => {
  const registry = seedExchangeOntology(new OntologyRegistry());

  it("registers the core exchange object types with primary keys among their properties", () => {
    const ids = registry.listObjectTypes().map((t) => t.id).sort();
    assert.deepEqual(ids, ["Account", "Asset", "LedgerEntry", "Order", "Trade", "Wallet"]);
    for (const t of registry.listObjectTypes()) {
      assert.ok(t.primaryKey in t.properties, `${t.id} primary key is a property`);
    }
  });

  it("only links registered object types", () => {
    const links = registry.listLinkTypes();
    assert.deepEqual(links.map((l) => l.id).sort(), ["fills", "owns", "placed_by", "records"]);
    for (const l of links) {
      assert.ok(registry.getObjectType(l.sourceType), `${l.id} source`);
      assert.ok(registry.getObjectType(l.targetType), `${l.id} target`);
    }
  });

  it("defines metrics over registered types, with open statuses a subset of order statuses", () => {
    for (const m of registry.listMetrics()) assert.ok(registry.getObjectType(m.objectType), m.id);
    assert.deepEqual(registry.listMetrics().map((m) => m.id).sort(), ["open_order_count", "realised_pnl", "volume"]);
    for (const s of OPEN_ORDER_STATUSES) assert.ok((ORDER_STATUSES as readonly string[]).includes(s));
  });

  it("marks monetary balances and email as sensitive", () => {
    assert.equal(registry.getObjectType("Account")!.properties.email.sensitive, true);
    assert.equal(registry.getObjectType("Wallet")!.properties.balance_cents.sensitive, true);
  });

  it("cannot be seeded twice into the same registry", () => {
    assert.throws(() => seedExchangeOntology(registry));
  });
});

describe("docs/ONTOLOGY.md stays in sync with the seed", () => {
  it("mentions every seeded object type, link type and metric", async () => {
    const { readFile } = await import("node:fs/promises");
    const doc = await readFile(new URL("../../docs/ONTOLOGY.md", import.meta.url), "utf8");
    const reg = seedExchangeOntology(new OntologyRegistry());
    for (const t of reg.listObjectTypes()) assert.ok(doc.includes(t.id), `doc mentions ${t.id}`);
    for (const l of reg.listLinkTypes()) assert.ok(doc.includes(l.id), `doc mentions link ${l.id}`);
    for (const m of reg.listMetrics()) assert.ok(doc.includes(m.id), `doc mentions metric ${m.id}`);
  });
});
