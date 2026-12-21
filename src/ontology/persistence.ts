import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AuditLog, type AuditEntry } from "./audit.ts";
import { canonicalJson } from "./canonical.ts";
import { LineageGraph, type LineageSnapshot } from "./lineage.ts";
import { validatePolicySet, type PolicySet } from "./policy.ts";
import { OntologyRegistry, type RegistrySnapshot } from "./registry.ts";
import { OntologyStore, type StoreSnapshot } from "./store.ts";
import { OntologyValidationError } from "./types.ts";

export { canonicalJson } from "./canonical.ts";

/** On-disk format version. Bump when the envelope shape changes. */
export const ONTOLOGY_FILE_FORMAT = 2;
/** Older formats still readable: 1 had no policy set and no audit log. */
const SUPPORTED_FORMATS: readonly number[] = [1, 2];

export interface OntologyState {
  registry: OntologyRegistry;
  store: OntologyStore;
  lineage: LineageGraph;
  /** Governed RBAC/ABAC policy set, when the state carries one. */
  policySet?: PolicySet;
  /** Append-only hash-chained action audit log, when the state carries one. */
  audit?: AuditLog;
}

export interface OntologyPayload {
  registry: RegistrySnapshot;
  store: StoreSnapshot;
  lineage: LineageSnapshot;
  policies?: PolicySet;
  audit?: AuditEntry[];
}

export interface OntologyEnvelope {
  format: number;
  savedAt: string;
  /** Monotonic save counter for this file; lets readers detect stale copies. */
  generation: number;
  /** sha256 over the canonical JSON of `payload`. */
  sha256: string;
  payload: OntologyPayload;
}

export function digestPayload(payload: OntologyPayload): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function snapshotState(state: OntologyState): OntologyPayload {
  return {
    registry: state.registry.snapshot(),
    store: state.store.snapshot(),
    lineage: state.lineage.snapshot(),
    ...(state.policySet ? { policies: structuredClone(state.policySet) } : {}),
    ...(state.audit ? { audit: state.audit.snapshot() } : {}),
  };
}

/** Rebuilds live objects from a payload; every definition, object and link is re-validated. */
export function restoreState(payload: OntologyPayload, opts: { now?: () => Date } = {}): OntologyState {
  const registry = OntologyRegistry.fromSnapshot(payload.registry, opts);
  const store = OntologyStore.fromSnapshot(registry, payload.store, opts);
  const lineage = LineageGraph.fromSnapshot(payload.lineage, { registry, ...opts });
  const state: OntologyState = { registry, store, lineage };
  if (payload.policies !== undefined) {
    const issues = validatePolicySet(registry, payload.policies);
    if (issues.length) throw new OntologyValidationError("Corrupt policy set", issues);
    state.policySet = structuredClone(payload.policies);
  }
  if (payload.audit !== undefined) {
    if (!Array.isArray(payload.audit)) throw new OntologyValidationError("Corrupt audit log", ["audit is not an array"]);
    state.audit = AuditLog.fromSnapshot(payload.audit);
  }
  return state;
}

export function encodeEnvelope(state: OntologyState, generation: number, savedAt: Date): OntologyEnvelope {
  const payload = snapshotState(state);
  return { format: ONTOLOGY_FILE_FORMAT, savedAt: savedAt.toISOString(), generation, sha256: digestPayload(payload), payload };
}

/** Validates an untrusted envelope (format, shape, digest) and restores it. */
export function decodeEnvelope(raw: unknown, opts: { now?: () => Date } = {}): { state: OntologyState; envelope: OntologyEnvelope } {
  const issues: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OntologyValidationError("Corrupt ontology file", ["root is not an object"]);
  }
  const env = raw as Partial<OntologyEnvelope>;
  if (!SUPPORTED_FORMATS.includes(env.format as number)) issues.push(`unsupported format ${String(env.format)}`);
  if (typeof env.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(env.sha256)) issues.push("missing sha256");
  if (!Number.isInteger(env.generation) || (env.generation as number) < 0) issues.push("invalid generation");
  const p = env.payload as Partial<OntologyPayload> | undefined;
  if (!p || typeof p !== "object" || !p.registry || !p.store || !p.lineage) issues.push("payload incomplete");
  if (issues.length) throw new OntologyValidationError("Corrupt ontology file", issues);
  const actual = digestPayload(env.payload as OntologyPayload);
  if (actual !== env.sha256) {
    throw new OntologyValidationError("Corrupt ontology file", ["sha256 mismatch: payload was modified or truncated"]);
  }
  return { state: restoreState(env.payload as OntologyPayload, opts), envelope: env as OntologyEnvelope };
}

/**
 * File-backed persistence for the ontology (registry + object/link store +
 * lineage graph) as one JSON document. Writes are atomic: the document goes to
 * a unique temp file in the same directory, is fsynced, then renamed over the
 * target, so a crash leaves either the old or the new file, never a torn one.
 * Saves are serialised per instance so concurrent callers cannot interleave.
 */
export class OntologyFileStore {
  readonly path: string;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private now: () => Date;

  constructor(path: string, opts: { now?: () => Date } = {}) {
    this.path = path;
    this.now = opts.now ?? (() => new Date());
  }

  /** Default location: $ONTOLOGY_DATA_DIR/ontology.json, else ./data/ontology/ontology.json. */
  static defaultPath(env: Record<string, string | undefined> = process.env): string {
    return join(env.ONTOLOGY_DATA_DIR || join("data", "ontology"), "ontology.json");
  }

  /** Loads the file, or returns null when it does not exist yet. Corrupt files throw. */
  async load(): Promise<OntologyState | null> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new OntologyValidationError("Corrupt ontology file", ["not valid JSON"]);
    }
    const { state, envelope } = decodeEnvelope(raw, { now: this.now });
    this.generation = Math.max(this.generation, envelope.generation);
    return state;
  }

  /** Loads existing state or initialises (and persists) it with `init`. */
  async loadOrInit(init: () => OntologyState): Promise<OntologyState> {
    const existing = await this.load();
    if (existing) return existing;
    const fresh = init();
    await this.save(fresh);
    return fresh;
  }

  save(state: OntologyState): Promise<OntologyEnvelope> {
    // Snapshot synchronously so later in-memory mutations do not leak into this write.
    const envelope = encodeEnvelope(state, ++this.generation, this.now());
    const run = this.queue.then(() => this.writeAtomic(envelope));
    this.queue = run.catch(() => undefined);
    return run.then(() => envelope);
  }

  private async writeAtomic(envelope: OntologyEnvelope): Promise<void> {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true });
    const tmp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(`${JSON.stringify(envelope, null, 2)}\n`, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }
}
