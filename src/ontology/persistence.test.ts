import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AuditLog } from "./audit.ts";
import { seedExchangeLineage } from "./lineage.ts";
import { computeMetric } from "./metrics.ts";
import {
  canonicalJson,
  decodeEnvelope,
  digestPayload,
  encodeEnvelope,
  OntologyFileStore,
  snapshotState,
  type OntologyState,
} from "./persistence.ts";
import { EXCHANGE_POLICIES, validatePolicySet } from "./policy.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

const fixedClock = () => new Date("2026-12-20T12:40:00.000Z");
const dirs: string[] = [];

after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function tempDir() {
  const d = await mkdtemp(join(tmpdir(), "ontology-persist-"));
  dirs.push(d);
  return d;
}

function seededState(): OntologyState {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: fixedClock }));
  const store = new OntologyStore(registry, { now: fixedClock });
  store.upsert("Account", {
    account_id: "a1",
    display_name: "Acct a1",
    tier: "retail",
    status: "active",
    created_at: "2026-12-01T00:00:00Z",
  });
  store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100, held_cents: 0 });
  store.link("owns", "a1", "w1");
  store.upsert("Order", {
    order_id: "o1",
    account_id: "a1",
    asset_symbol: "CDAT",
    side: "buy",
    order_type: "limit",
    quantity: 2,
    filled_quantity: 2,
    limit_price_cents: 1000,
    status: "filled",
    placed_at: "2026-12-20T09:00:00Z",
  });
  store.link("placed_by", "o1", "a1");
  store.upsert("Trade", {
    trade_id: "t1",
    asset_symbol: "CDAT",
    account_id: "a1",
    side: "buy",
    price_cents: 1000,
    quantity: 2,
    realized_pnl_cents: 150,
    fee_cents: 5,
    executed_at: "2026-12-20T10:00:00Z",
  });
  store.link("fills", "t1", "o1");
  return { registry, store, lineage: seedExchangeLineage(registry, { now: fixedClock }) };
}

describe("ontology persistence", () => {
  it("canonical JSON is key-order independent", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
    assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
  });

  it("round-trips registry, objects, links and lineage through a file", async () => {
    const path = join(await tempDir(), "nested", "ontology.json");
    const fs = new OntologyFileStore(path, { now: fixedClock });
    assert.equal(await fs.load(), null);
    const state = seededState();
    const env = await fs.save(state);
    assert.equal(env.generation, 1);
    assert.equal(env.sha256, digestPayload(snapshotState(state)));

    const loaded = await new OntologyFileStore(path, { now: fixedClock }).load();
    assert.ok(loaded);
    assert.deepEqual(snapshotState(loaded), snapshotState(state));
    assert.deepEqual(loaded.store.listLinks("fills").map((l) => [l.source, l.target]), [["t1", "o1"]]);
    assert.deepEqual(computeMetric(loaded.store, "volume").rows[0]?.value, 2000);
    assert.deepEqual(computeMetric(loaded.store, "realised_pnl").rows[0]?.value, 150);
    assert.ok(loaded.lineage.impactOf("field:Trade.price_cents").some((e) => e.node.id === "metric:volume"));
    // Restored store still enforces cardinality.
    loaded.store.upsert("Account", {
      account_id: "a2",
      display_name: "Acct a2",
      tier: "retail",
      status: "active",
      created_at: "2026-12-01T00:00:00Z",
    });
    assert.throws(() => loaded.store.link("owns", "a2", "w1"), /already has a Account/);
  });

  it("writes atomically and leaves no temp files; generation increases", async () => {
    const dir = await tempDir();
    const path = join(dir, "ontology.json");
    const fs = new OntologyFileStore(path, { now: fixedClock });
    const state = seededState();
    const saves = await Promise.all([fs.save(state), fs.save(state), fs.save(state)]);
    assert.deepEqual(saves.map((s) => s.generation), [1, 2, 3]);
    assert.deepEqual(await readdir(dir), ["ontology.json"]);
    const onDisk = JSON.parse(await readFile(path, "utf8"));
    assert.equal(onDisk.generation, 3);
    const reopened = new OntologyFileStore(path, { now: fixedClock });
    await reopened.load();
    assert.equal((await reopened.save(state)).generation, 4);
  });

  it("a failed save rejects, leaves no temp file, and does not block later saves", async () => {
    const dir = await tempDir();
    // Parent path is a regular file, so mkdir/open must fail.
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "x");
    const bad = new OntologyFileStore(join(blocker, "sub", "ontology.json"), { now: fixedClock });
    const state = seededState();
    await assert.rejects(bad.save(state));
    await assert.rejects(bad.save(state));
    assert.deepEqual((await readdir(dir)).sort(), ["blocker"]);
    const good = new OntologyFileStore(join(dir, "ok.json"), { now: fixedClock });
    assert.equal((await good.save(state)).generation, 1);
  });

  it("snapshots at save time, so later mutations are not written by that save", async () => {
    const path = join(await tempDir(), "ontology.json");
    const fs = new OntologyFileStore(path, { now: fixedClock });
    const state = seededState();
    const pending = fs.save(state);
    state.store.delete("Trade", "t1");
    await pending;
    const loaded = await fs.load();
    assert.ok(loaded?.store.get("Trade", "t1"));
  });

  it("rejects tampered payloads via the sha256 digest", async () => {
    const path = join(await tempDir(), "ontology.json");
    const fs = new OntologyFileStore(path, { now: fixedClock });
    await fs.save(seededState());
    const doc = JSON.parse(await readFile(path, "utf8"));
    doc.payload.store.objects.Trade.t1.realized_pnl_cents = 999999;
    await writeFile(path, JSON.stringify(doc));
    await assert.rejects(fs.load(), (err: unknown) => {
      assert.ok(err instanceof OntologyValidationError);
      assert.match(err.issues.join(";"), /sha256 mismatch/);
      return true;
    });
  });

  it("rejects invalid JSON, wrong format and incomplete envelopes", async () => {
    const path = join(await tempDir(), "ontology.json");
    const fs = new OntologyFileStore(path);
    await writeFile(path, "{not json");
    await assert.rejects(fs.load(), /Corrupt ontology file/);
    const env = encodeEnvelope(seededState(), 1, fixedClock());
    assert.throws(() => decodeEnvelope({ ...env, format: 99 }), OntologyValidationError);
    assert.throws(() => decodeEnvelope({ ...env, payload: { registry: env.payload.registry } }), OntologyValidationError);
    assert.throws(() => decodeEnvelope([]), OntologyValidationError);
    assert.throws(() => decodeEnvelope({ ...env, generation: -1 }), OntologyValidationError);
  });

  it("re-validates data even when the digest matches (schema-invalid object)", () => {
    const env = encodeEnvelope(seededState(), 1, fixedClock());
    const payload = structuredClone(env.payload);
    (payload.store.objects.Trade.t1 as Record<string, unknown>).price_cents = "free";
    assert.throws(
      () => decodeEnvelope({ ...env, payload, sha256: digestPayload(payload) }),
      /Corrupt snapshot Trade/,
    );
  });

  it("loadOrInit seeds once and reuses the file afterwards", async () => {
    const path = join(await tempDir(), "ontology.json");
    let inits = 0;
    const init = () => {
      inits++;
      return seededState();
    };
    const first = await new OntologyFileStore(path, { now: fixedClock }).loadOrInit(init);
    const second = await new OntologyFileStore(path, { now: fixedClock }).loadOrInit(init);
    assert.equal(inits, 1);
    assert.deepEqual(snapshotState(second), snapshotState(first));
  });

  it("defaultPath honours ONTOLOGY_DATA_DIR", () => {
    assert.equal(OntologyFileStore.defaultPath({ ONTOLOGY_DATA_DIR: "/srv/onto" }), join("/srv/onto", "ontology.json"));
    assert.equal(OntologyFileStore.defaultPath({}), join("data", "ontology", "ontology.json"));
  });

  it("round-trips the policy set and the audit log, keeping the hash chain intact", async () => {
    const path = join(await tempDir(), "ontology.json");
    const state = seededState();
    const audit = new AuditLog();
    audit.append({ at: "2026-12-20T12:00:00.000Z", principal: "alice", action: "place_order", outcome: "planned", dryRun: true, params: { order_id: "o1" } });
    audit.append({ at: "2026-12-20T12:00:01.000Z", principal: "alice", action: "place_order", outcome: "applied", dryRun: false, params: { order_id: "o1" } });
    const withMeta: OntologyState = { ...state, policySet: EXCHANGE_POLICIES, audit };
    await new OntologyFileStore(path, { now: fixedClock }).save(withMeta);

    const loaded = await new OntologyFileStore(path, { now: fixedClock }).load();
    assert.ok(loaded);
    assert.deepEqual(loaded.policySet, EXCHANGE_POLICIES);
    assert.equal(validatePolicySet(loaded.registry, loaded.policySet!).length, 0);
    assert.ok(loaded.audit);
    assert.deepEqual(loaded.audit.list(), audit.list());
    assert.equal(loaded.audit.head, audit.head);
    assert.deepEqual(AuditLog.verify(loaded.audit.list()), { ok: true });
    // The restored log stays append-only and continues the same chain.
    const next = loaded.audit.append({ at: "2026-12-20T12:00:02.000Z", principal: "ops-1", action: "cancel_order", outcome: "denied", dryRun: true, params: {} });
    assert.equal(next.seq, 2);
    assert.equal(next.prev, audit.head);
    assert.deepEqual(AuditLog.verify(loaded.audit.list()), { ok: true });
  });

  it("rejects a tampered audit chain even when the envelope digest is recomputed", () => {
    const state = seededState();
    const audit = new AuditLog();
    audit.append({ at: "2026-12-20T12:00:00.000Z", principal: "alice", action: "place_order", outcome: "planned", dryRun: true, params: { order_id: "o1" } });
    audit.append({ at: "2026-12-20T12:00:01.000Z", principal: "alice", action: "place_order", outcome: "applied", dryRun: false, params: { order_id: "o1" } });
    const env = encodeEnvelope({ ...state, policySet: EXCHANGE_POLICIES, audit }, 1, fixedClock());
    const tampered = structuredClone(env.payload);
    (tampered.audit![0] as { outcome: string }).outcome = "denied";
    assert.throws(
      () => decodeEnvelope({ ...env, payload: tampered, sha256: digestPayload(tampered) }),
      (err: unknown) => {
        assert.ok(err instanceof OntologyValidationError);
        assert.match(err.issues.join(";"), /entry 0: hash mismatch/);
        return true;
      },
    );
    const dropped = structuredClone(env.payload);
    dropped.audit = dropped.audit!.slice(0, 1);
    // Truncation alone still verifies as a shorter chain; the envelope digest is what catches it.
    assert.throws(() => decodeEnvelope({ ...env, payload: dropped }), /sha256 mismatch/);
  });

  it("rejects an invalid policy set even when the envelope digest matches", () => {
    const env = encodeEnvelope(seededState(), 1, fixedClock());
    const payload = structuredClone(env.payload);
    payload.policies = { objects: [{ objectType: "NoSuchType", roles: ["ops"] }] };
    assert.throws(
      () => decodeEnvelope({ ...env, payload, sha256: digestPayload(payload) }),
      (err: unknown) => {
        assert.ok(err instanceof OntologyValidationError);
        assert.match(err.message, /Corrupt policy set/);
        assert.match(err.issues.join(";"), /unknown object type "NoSuchType"/);
        return true;
      },
    );
  });

  it("still loads format-1 files written before policies and audit were persisted", () => {
    const env = encodeEnvelope(seededState(), 1, fixedClock());
    const legacy = {
      ...env,
      format: 1,
      payload: { registry: env.payload.registry, store: env.payload.store, lineage: env.payload.lineage },
    };
    const { state } = decodeEnvelope({ ...legacy, sha256: digestPayload(legacy.payload) });
    assert.equal(state.policySet, undefined);
    assert.equal(state.audit, undefined);
    assert.equal(state.store.get("Trade", "t1")?.trade_id, "t1");
  });

  it("keeps a recorded deprecation and its version history across a file round-trip", async () => {
    const path = join(await tempDir(), "dep.json");
    const fs = new OntologyFileStore(path, { now: fixedClock });
    const state = seededState();
    state.registry.deprecateObjectType("Asset", "replaced by Instrument");
    await fs.save(state);
    const loaded = await new OntologyFileStore(path, { now: fixedClock }).load();
    assert.ok(loaded);
    assert.equal(loaded.registry.getObjectType("Asset")?.deprecated?.reason, "replaced by Instrument");
    assert.deepEqual(snapshotState(loaded), snapshotState(state));
  });
});
