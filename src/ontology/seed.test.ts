import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OntologyRegistry } from "./registry.ts";
import { OPEN_ORDER_STATUSES, ORDER_STATUSES, seedExchangeOntology } from "./seed.ts";

const clock = () => new Date("2026-12-20T00:00:00.000Z");
const seeded = () => seedExchangeOntology(new OntologyRegistry({ now: clock }));

describe("seedExchangeOntology", () => {
  it("registers the core exchange object types with primary keys that are required properties", () => {
    const reg = seeded();
    const ids = reg.listObjectTypes().map((t) => t.id).sort();
    assert.deepEqual(ids, ["Account", "Asset", "LedgerEntry", "Order", "Trade", "Wallet"]);
    for (const t of reg.listObjectTypes()) {
      assert.ok(t.properties[t.primaryKey], `${t.id} primary key ${t.primaryKey} is a property`);
      assert.equal(t.properties[t.primaryKey].required, true, `${t.id} primary key is required`);
    }
  });

  it("link types connect registered object types", () => {
    const reg = seeded();
    const links = reg.listLinkTypes();
    assert.equal(links.length, 4);
    for (const l of links) {
      assert.ok(reg.getObjectType(l.sourceType), `${l.id} source ${l.sourceType}`);
      assert.ok(reg.getObjectType(l.targetType), `${l.id} target ${l.targetType}`);
    }
  });

  it("metrics reference real properties on their object type", () => {
    const reg = seeded();
    const metrics = reg.listMetrics();
    assert.deepEqual(metrics.map((m) => m.id).sort(), ["open_order_count", "realised_pnl", "volume"]);
    for (const m of metrics) {
      const type = reg.getObjectType(m.objectType);
      assert.ok(type, `${m.id} object type`);
      const measure = m.measure;
      const props = typeof measure === "string" ? [measure] : measure ? measure.multiply : [];
      for (const p of [...props, ...(m.filter ?? []).map((f) => f.property)]) {
        assert.ok(type.properties[p], `${m.id} references unknown property ${p}`);
      }
    }
  });

  it("open order statuses are a subset of all order statuses and match the Order enum", () => {
    for (const s of OPEN_ORDER_STATUSES) assert.ok((ORDER_STATUSES as readonly string[]).includes(s));
    const order = seeded().getObjectType("Order");
    assert.deepEqual(order?.properties.status.enum, [...ORDER_STATUSES]);
  });

  it("cannot be seeded twice into the same registry", () => {
    const reg = seeded();
    assert.throws(() => seedExchangeOntology(reg));
  });
});
