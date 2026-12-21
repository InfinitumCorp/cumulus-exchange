import {
  OntologyValidationError,
  type LinkTypeDefinition,
  type MetricDefinition,
  type ObjectTypeDefinition,
  type ObjectTypeInput,
  type PropertyDefinition,
  type SchemaChange,
} from "./types.ts";
import {
  validateLinkTypeShape,
  validateMetricShape,
  validateObjectTypeShape,
} from "./validation.ts";

export interface RegistrySnapshot {
  objectTypes: ObjectTypeDefinition[];
  linkTypes: LinkTypeDefinition[];
  metrics: MetricDefinition[];
  history: SchemaChange[];
}

function normaliseProperties(
  props: ObjectTypeInput["properties"],
): Record<string, PropertyDefinition> {
  const out: Record<string, PropertyDefinition> = {};
  for (const [name, p] of Object.entries(props ?? {})) {
    // defineProperty so a "__proto__" key becomes an own property (and is then
    // rejected by name validation) instead of silently replacing the prototype.
    Object.defineProperty(out, name, {
      value: typeof p === "string" ? { type: p } : { ...p },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function canonicalMetricKey(m: MetricDefinition): string {
  const filter = [...(m.filter ?? [])]
    .map((p) => JSON.stringify([p.property, p.op, p.value]))
    .sort();
  return JSON.stringify([m.objectType, m.aggregation, m.measure ?? null, filter]);
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

/**
 * Unity-Catalog-style ontology registry. Definitions are validated on
 * registration, schema changes bump a monotonic version and are recorded in
 * an append-only history, and every metric has exactly one canonical
 * computation (a second name for the same computation is rejected).
 */
export class OntologyRegistry {
  private objectTypes = new Map<string, ObjectTypeDefinition>();
  private linkTypes = new Map<string, LinkTypeDefinition>();
  private metrics = new Map<string, MetricDefinition>();
  private history: SchemaChange[] = [];
  private now: () => Date;

  constructor(opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date());
  }

  private record(change: Omit<SchemaChange, "at">): void {
    this.history.push(Object.freeze({ ...change, at: this.now().toISOString() }));
  }

  registerObjectType(input: ObjectTypeInput): ObjectTypeDefinition {
    if (this.objectTypes.has(input?.id)) {
      throw new OntologyValidationError("Invalid object type", [`object type "${input.id}" already exists`]);
    }
    const def: ObjectTypeDefinition = {
      ...clone({ ...input, properties: undefined }),
      properties: normaliseProperties(input?.properties),
      schemaVersion: 1,
    };
    delete (def as { deprecated?: unknown }).deprecated;
    const issues = validateObjectTypeShape(def);
    if (issues.length) throw new OntologyValidationError("Invalid object type", issues);
    this.objectTypes.set(def.id, def);
    this.record({ kind: "object_type", id: def.id, version: 1, change: "registered" });
    return clone(def);
  }

  /**
   * Evolves an object type. Only additive, backwards-compatible changes are
   * allowed: new optional properties, description/tag/metadata edits. Removing
   * or retyping a property, changing the primary key or making an existing
   * property required would break stored objects and downstream consumers.
   */
  updateObjectType(id: string, input: ObjectTypeInput): ObjectTypeDefinition {
    const current = this.objectTypes.get(id);
    if (!current) throw new OntologyValidationError("Unknown object type", [id]);
    if (input.id !== id) throw new OntologyValidationError("Invalid update", ["id cannot change"]);
    const next: ObjectTypeDefinition = {
      ...clone({ ...input, properties: undefined }),
      properties: normaliseProperties(input.properties),
      schemaVersion: current.schemaVersion + 1,
    };
    if (current.deprecated) next.deprecated = current.deprecated;
    const issues = validateObjectTypeShape(next);
    if (next.primaryKey !== current.primaryKey) issues.push("primaryKey cannot change");
    const added: string[] = [];
    for (const [name, prev] of Object.entries(current.properties)) {
      const p = Object.hasOwn(next.properties, name) ? next.properties[name] : undefined;
      if (!p) issues.push(`property "${name}" cannot be removed (deprecate the type instead)`);
      else if (p.type !== prev.type) issues.push(`property "${name}" cannot change type`);
      else if (p.required && !prev.required) issues.push(`property "${name}" cannot become required`);
    }
    for (const [name, p] of Object.entries(next.properties)) {
      if (!Object.hasOwn(current.properties, name)) {
        if (p.required) issues.push(`new property "${name}" must be optional`);
        added.push(name);
      }
    }
    if (issues.length) throw new OntologyValidationError("Incompatible schema change", issues);
    this.objectTypes.set(id, next);
    this.record({
      kind: "object_type",
      id,
      version: next.schemaVersion,
      change: "updated",
      detail: added.length ? `added ${added.join(", ")}` : "metadata",
    });
    return clone(next);
  }

  deprecateObjectType(id: string, reason: string, replacedBy?: string): ObjectTypeDefinition {
    const current = this.objectTypes.get(id);
    if (!current) throw new OntologyValidationError("Unknown object type", [id]);
    if (!reason || !reason.trim()) throw new OntologyValidationError("Invalid deprecation", ["reason is required"]);
    if (replacedBy !== undefined && !this.objectTypes.has(replacedBy)) {
      throw new OntologyValidationError("Invalid deprecation", [`unknown replacement "${replacedBy}"`]);
    }
    const next: ObjectTypeDefinition = {
      ...current,
      schemaVersion: current.schemaVersion + 1,
      deprecated: { at: this.now().toISOString(), reason, ...(replacedBy ? { replacedBy } : {}) },
    };
    this.objectTypes.set(id, next);
    this.record({ kind: "object_type", id, version: next.schemaVersion, change: "deprecated", detail: reason });
    return clone(next);
  }

  registerLinkType(def: LinkTypeDefinition): LinkTypeDefinition {
    if (this.linkTypes.has(def?.id)) {
      throw new OntologyValidationError("Invalid link type", [`link type "${def.id}" already exists`]);
    }
    const issues = validateLinkTypeShape(def, (t) => this.objectTypes.has(t));
    for (const t of [def.sourceType, def.targetType]) {
      if (this.objectTypes.get(t)?.deprecated) issues.push(`object type "${t}" is deprecated`);
    }
    if (issues.length) throw new OntologyValidationError("Invalid link type", issues);
    const stored = clone(def);
    this.linkTypes.set(def.id, stored);
    this.record({ kind: "link_type", id: def.id, version: 1, change: "registered" });
    return clone(stored);
  }

  registerMetric(def: MetricDefinition): MetricDefinition {
    if (this.metrics.has(def?.id)) {
      throw new OntologyValidationError("Invalid metric", [`metric "${def.id}" already exists`]);
    }
    const issues = validateMetricShape(def, (t) => this.objectTypes.get(t));
    if (issues.length === 0) {
      const key = canonicalMetricKey(def);
      for (const m of this.metrics.values()) {
        if (canonicalMetricKey(m) === key) {
          issues.push(`computation already governed as metric "${m.id}"`);
        }
      }
    }
    if (issues.length) throw new OntologyValidationError("Invalid metric", issues);
    const stored = clone(def);
    this.metrics.set(def.id, stored);
    this.record({ kind: "metric", id: def.id, version: 1, change: "registered" });
    return clone(stored);
  }

  getObjectType(id: string): ObjectTypeDefinition | undefined {
    const t = this.objectTypes.get(id);
    return t ? clone(t) : undefined;
  }

  getLinkType(id: string): LinkTypeDefinition | undefined {
    const l = this.linkTypes.get(id);
    return l ? clone(l) : undefined;
  }

  getMetric(id: string): MetricDefinition | undefined {
    const m = this.metrics.get(id);
    return m ? clone(m) : undefined;
  }

  listObjectTypes(opts: { includeDeprecated?: boolean; tag?: string } = {}): ObjectTypeDefinition[] {
    return [...this.objectTypes.values()]
      .filter((t) => opts.includeDeprecated || !t.deprecated)
      .filter((t) => !opts.tag || (t.tags ?? []).includes(opts.tag))
      .map(clone);
  }

  listLinkTypes(objectType?: string): LinkTypeDefinition[] {
    return [...this.linkTypes.values()]
      .filter((l) => !objectType || l.sourceType === objectType || l.targetType === objectType)
      .map(clone);
  }

  listMetrics(objectType?: string): MetricDefinition[] {
    return [...this.metrics.values()].filter((m) => !objectType || m.objectType === objectType).map(clone);
  }

  getHistory(id?: string): SchemaChange[] {
    return this.history.filter((h) => !id || h.id === id).map((h) => ({ ...h }));
  }

  snapshot(): RegistrySnapshot {
    return {
      objectTypes: [...this.objectTypes.values()].map(clone),
      linkTypes: [...this.linkTypes.values()].map(clone),
      metrics: [...this.metrics.values()].map(clone),
      history: this.history.map((h) => ({ ...h })),
    };
  }

  /** Rebuilds a registry from a snapshot, re-validating every definition. */
  static fromSnapshot(snap: RegistrySnapshot, opts: { now?: () => Date } = {}): OntologyRegistry {
    const reg = new OntologyRegistry(opts);
    for (const t of snap.objectTypes) {
      const issues = validateObjectTypeShape(t);
      if (!Number.isSafeInteger(t.schemaVersion) || t.schemaVersion < 1) issues.push("schemaVersion must be >= 1");
      if (issues.length) throw new OntologyValidationError(`Corrupt snapshot object type ${t.id}`, issues);
      reg.objectTypes.set(t.id, clone(t));
    }
    for (const l of snap.linkTypes) {
      const issues = validateLinkTypeShape(l, (id) => reg.objectTypes.has(id));
      if (issues.length) throw new OntologyValidationError(`Corrupt snapshot link type ${l.id}`, issues);
      reg.linkTypes.set(l.id, clone(l));
    }
    for (const m of snap.metrics) {
      const issues = validateMetricShape(m, (id) => {
        const t = reg.objectTypes.get(id);
        // Metrics may legitimately predate a deprecation; don't reject on reload.
        return t ? { ...t, deprecated: undefined } : undefined;
      });
      if (issues.length) throw new OntologyValidationError(`Corrupt snapshot metric ${m.id}`, issues);
      reg.metrics.set(m.id, clone(m));
    }
    reg.history = snap.history.map((h) => Object.freeze({ ...h }));
    return reg;
  }
}
