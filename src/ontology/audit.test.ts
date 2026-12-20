import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AUDIT_GENESIS, AuditLog, type AuditEntryBody } from "./audit.ts";
import { OntologyValidationError } from "./types.ts";

const body = (over: Partial<AuditEntryBody> = {}): AuditEntryBody => ({
  at: "2026-01-01T00:00:00.000Z",
  principal: "u1",
  action: "a",
  outcome: "applied",
  dryRun: false,
  params: { k: 1 },
  ...over,
});

const build = () => {
  const log = new AuditLog();
  log.append(body());
  log.append(body({ action: "b" }));
  log.append(body({ action: "c", outcome: "denied", detail: "no" }));
  return log;
};

describe("AuditLog", () => {
  it("chains entries from genesis and exposes head", () => {
    const log = new AuditLog();
    assert.equal(log.head, AUDIT_GENESIS);
    const e0 = log.append(body());
    const e1 = log.append(body({ action: "b" }));
    assert.equal(e0.prev, AUDIT_GENESIS);
    assert.equal(e1.prev, e0.hash);
    assert.equal(e1.seq, 1);
    assert.equal(log.head, e1.hash);
    assert.deepEqual(AuditLog.verify(log.list()), { ok: true });
  });

  it("deep-freezes entries and isolates them from the caller's body", () => {
    const params = { nested: { v: 1 } };
    const log = new AuditLog();
    const e = log.append(body({ params }));
    params.nested.v = 2;
    assert.equal((e.params.nested as { v: number }).v, 1);
    assert.ok(Object.isFrozen(e));
    assert.ok(Object.isFrozen(e.params.nested));
    assert.notEqual(log.list(), log.list());
  });

  it("detects tampering, reordering, dropped entries and bad links", () => {
    const snap = build().snapshot();

    const edited = structuredClone(snap);
    edited[1]!.principal = "evil";
    assert.deepEqual(AuditLog.verify(edited), { ok: false, seq: 1, reason: "hash mismatch" });

    assert.deepEqual(AuditLog.verify([snap[0]!, snap[2]!]), { ok: false, seq: 1, reason: "sequence gap" });
    assert.deepEqual(AuditLog.verify([snap[1]!, snap[0]!, snap[2]!]), { ok: false, seq: 0, reason: "sequence gap" });

    const relinked = structuredClone(snap);
    relinked[2]!.prev = AUDIT_GENESIS;
    assert.deepEqual(AuditLog.verify(relinked), { ok: false, seq: 2, reason: "broken prev link" });

    assert.deepEqual(AuditLog.verify([]), { ok: true });
  });

  it("round-trips through snapshot and continues the chain", () => {
    const log = build();
    const restored = AuditLog.fromSnapshot(log.snapshot());
    assert.equal(restored.head, log.head);
    const next = restored.append(body({ action: "d" }));
    assert.equal(next.seq, 3);
    assert.equal(next.prev, log.head);
  });

  it("refuses to restore a corrupt snapshot", () => {
    const snap = build().snapshot();
    snap[0]!.action = "tampered";
    assert.throws(() => AuditLog.fromSnapshot(snap), OntologyValidationError);
  });

  it("hashes the JSON-normalised body so undefined fields survive snapshot verification", () => {
    const log = new AuditLog();
    log.append(body({ detail: undefined, planHash: undefined, params: { a: undefined, b: 1 } }));
    assert.deepEqual(AuditLog.verify(log.list()), { ok: true });
    const restored = AuditLog.fromSnapshot(log.snapshot());
    assert.equal(restored.head, log.head);
  });
});
