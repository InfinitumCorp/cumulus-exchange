import { createHash } from "node:crypto";
import { canonicalJson } from "./persistence.ts";
import { OntologyValidationError } from "./types.ts";

// Append-only, hash-chained audit log for ontology actions. Same idea as the
// exchange's local ledger chain (src/lib/exchange/model.ts): each entry's hash
// covers the previous hash plus the canonical entry body, so editing,
// reordering or dropping any entry breaks verification.

export const AUDIT_GENESIS = "0".repeat(64);

export interface AuditEntryBody {
  at: string;
  principal: string;
  action: string;
  outcome: "planned" | "applied" | "denied" | "invalid";
  dryRun: boolean;
  params: Record<string, unknown>;
  detail?: string;
  planHash?: string;
}

export interface AuditEntry extends AuditEntryBody {
  seq: number;
  prev: string;
  hash: string;
}

export function hashAuditEntry(prev: string, seq: number, body: AuditEntryBody): string {
  return createHash("sha256").update(`${prev}|${seq}|${canonicalJson(body)}`).digest("hex");
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

export class AuditLog {
  private entries: AuditEntry[] = [];

  append(body: AuditEntryBody): AuditEntry {
    const seq = this.entries.length;
    const prev = seq ? this.entries[seq - 1].hash : AUDIT_GENESIS;
    const clean = JSON.parse(JSON.stringify(body)) as AuditEntryBody;
    const entry = deepFreeze({ ...clean, seq, prev, hash: hashAuditEntry(prev, seq, clean) });
    this.entries.push(entry);
    return entry;
  }

  /** Entries are deeply frozen; the returned array is a copy. */
  list(): readonly AuditEntry[] {
    return [...this.entries];
  }

  get head(): string {
    return this.entries.length ? this.entries[this.entries.length - 1].hash : AUDIT_GENESIS;
  }

  static verify(entries: readonly AuditEntry[]): { ok: true } | { ok: false; seq: number; reason: string } {
    let prev = AUDIT_GENESIS;
    for (let i = 0; i < entries.length; i++) {
      const { seq, prev: p, hash, ...body } = entries[i];
      if (seq !== i) return { ok: false, seq: i, reason: "sequence gap" };
      if (p !== prev) return { ok: false, seq: i, reason: "broken prev link" };
      if (hashAuditEntry(prev, seq, body) !== hash) return { ok: false, seq: i, reason: "hash mismatch" };
      prev = hash;
    }
    return { ok: true };
  }

  snapshot(): AuditEntry[] {
    return JSON.parse(JSON.stringify(this.entries));
  }

  /** Restores a log, refusing any chain that does not verify. */
  static fromSnapshot(entries: readonly AuditEntry[]): AuditLog {
    const v = AuditLog.verify(entries);
    if (!v.ok) throw new OntologyValidationError("Corrupt audit log", [`entry ${v.seq}: ${v.reason}`]);
    const log = new AuditLog();
    log.entries = entries.map((e) => deepFreeze(JSON.parse(JSON.stringify(e)) as AuditEntry));
    return log;
  }
}
