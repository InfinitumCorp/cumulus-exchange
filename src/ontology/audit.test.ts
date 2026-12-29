import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AUDIT_GENESIS, AuditLog, hashAuditEntry, type AuditEntryBody } from "./audit.ts";
import { OntologyValidationError } from "./types.ts";

const body = (n: number, extra: Partial<AuditEntryBody> = {}): AuditEntryBody => ({
  at: `2026-01-0${n}T00:00:00.000Z`,
  principal: "alice",
  action: "setPrice",
  outcome: "applied",
  dryRun: false,
  params: { n },
  ...extra,
});

function build(count = 3): AuditLog {
  const log = new AuditLog();
  for (let i = 1; i <= count; i++) log.append(body(i));
  return log;
}

describe("AuditLog", () => {
  it("chains entries from genesis and tracks head", () => {
    const log = new AuditLog();
    assert.equal(log.head, AUDIT_GENESIS);
    const a = log.append(body(1));
    const b = log.append(body(2));
    assert.equal(a.seq, 0);
    assert.equal(a.prev, AUDIT_GENESIS);
    assert.equal(b.prev, a.hash);
    assert.equal(log.head, b.hash);
    assert.deepEqual(AuditLog.verify(log.list()), { ok: true });
  });

  it("freezes entries deeply and does not alias caller params", () => {
    const params = { nested: { x: 1 } };
    const log = new AuditLog();
    const e = log.append(body(1, { params }));
    params.nested.x = 99;
    assert.equal((e.params.nested as { x: number }).x, 1);
    assert.ok(Object.isFrozen(e));
    assert.ok(Object.isFrozen(e.params.nested));
  });

  it("list returns a copy", () => {
    const log = build(2);
    const l = log.list() as unknown[];
    l.pop();
    assert.equal(log.list().length, 2);
  });

  it("rejects in-place mutation of listed entries", () => {
    "use strict";
    const log = build(2);
    const first = log.list()[0] as { principal: string };
    assert.throws(() => {
      first.principal = "mallory";
    }, TypeError);
    assert.equal(log.list()[0]!.principal, "alice");
  });

  it("detects tampered body, broken links, and sequence gaps", () => {
    const snap = build().snapshot();
    const t1 = structuredClone(snap);
    t1[1].principal = "mallory";
    assert.deepEqual(AuditLog.verify(t1), { ok: false, seq: 1, reason: "hash mismatch" });

    const t2 = structuredClone(snap);
    t2[2].prev = AUDIT_GENESIS;
    assert.deepEqual(AuditLog.verify(t2), { ok: false, seq: 2, reason: "broken prev link" });

    const t3 = snap.filter((_, i) => i !== 1);
    assert.deepEqual(AuditLog.verify(t3), { ok: false, seq: 1, reason: "sequence gap" });
  });

  it("round-trips through snapshot and keeps appending", () => {
    const log = build();
    const restored = AuditLog.fromSnapshot(log.snapshot());
    assert.equal(restored.head, log.head);
    const next = restored.append(body(4, { detail: "more" }));
    assert.equal(next.seq, 3);
    assert.deepEqual(AuditLog.verify(restored.list()), { ok: true });
  });

  it("refuses to restore a corrupt snapshot", () => {
    const snap = build().snapshot();
    snap[0].action = "evil";
    assert.throws(() => AuditLog.fromSnapshot(snap), OntologyValidationError);
  });

  it("detects removed head entries and reordered entries", () => {
    const entries = build(4).snapshot();
    assert.equal(AuditLog.verify(entries.slice(1)).ok, false);
    assert.equal(AuditLog.verify([entries[1], entries[0], ...entries.slice(2)]).ok, false);
    assert.equal(AuditLog.verify(entries.slice(0, 2)).ok, true);
  });

  it("hashAuditEntry is deterministic and sensitive to prev, seq and body", () => {
    const a = hashAuditEntry(AUDIT_GENESIS, 1, body(1));
    assert.equal(a, hashAuditEntry(AUDIT_GENESIS, 1, body(1)));
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, hashAuditEntry(AUDIT_GENESIS, 2, body(1)));
    assert.notEqual(a, hashAuditEntry("1".repeat(64), 1, body(1)));
    assert.notEqual(a, hashAuditEntry(AUDIT_GENESIS, 1, body(1, { principal: "bob" })));
  });
});

describe("hashAuditEntry determinism", () => {
  it("is key-order independent and sensitive to prev and seq", () => {
    const a = body(1);
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as AuditEntryBody;
    const h = hashAuditEntry(AUDIT_GENESIS, 0, a);
    assert.equal(h, hashAuditEntry(AUDIT_GENESIS, 0, reordered));
    assert.notEqual(h, hashAuditEntry(AUDIT_GENESIS, 1, a));
    assert.notEqual(h, hashAuditEntry("1".repeat(64), 0, a));
    assert.match(h, /^[0-9a-f]{64}$/);
  });

  it("empty log verifies, restores to genesis, and snapshots are isolated copies", () => {
    assert.deepEqual(AuditLog.verify([]), { ok: true });
    const empty = AuditLog.fromSnapshot([]);
    assert.equal(empty.head, AUDIT_GENESIS);
    assert.equal(empty.list().length, 0);
    const log = build(2);
    const snap = log.snapshot();
    snap[0].principal = "mallory";
    assert.equal(log.list()[0].principal, "alice");
    assert.deepEqual(AuditLog.verify(log.list()), { ok: true });
  });
});
