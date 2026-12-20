import type { OntologyRegistry } from "./registry.ts";
import { OntologyValidationError, type OntologyObject, type Predicate } from "./types.ts";
import { validateObjectInstance } from "./validation.ts";

export interface LinkInstance {
  linkType: string;
  source: string;
  target: string;
  createdAt: string;
}

export interface StoreSnapshot {
  objects: Record<string, Record<string, OntologyObject>>;
  links: LinkInstance[];
}

function pkString(v: unknown): string {
  return typeof v === "number" ? String(v) : (v as string);
}

export function matchesPredicate(obj: OntologyObject, p: Predicate): boolean {
  const v = obj[p.property];
  switch (p.op) {
    case "eq":
      return v === p.value;
    case "neq":
      return v !== p.value;
    case "in":
      return Array.isArray(p.value) && p.value.includes(v);
    case "gt":
      return v !== undefined && v !== null && (v as number) > (p.value as number);
    case "gte":
      return v !== undefined && v !== null && (v as number) >= (p.value as number);
    case "lt":
      return v !== undefined && v !== null && (v as number) < (p.value as number);
    case "lte":
      return v !== undefined && v !== null && (v as number) <= (p.value as number);
    case "contains":
      return typeof v === "string" && typeof p.value === "string" && v.toLowerCase().includes(p.value.toLowerCase());
    default:
      return false;
  }
}

/**
 * Typed object instances plus link instances. Every write is validated against
 * the registry: objects against their Object Type schema, links against the
 * Link Type's source/target type constraints and cardinality.
 */
export class OntologyStore {
  readonly registry: OntologyRegistry;
  private objects = new Map<string, Map<string, OntologyObject>>();
  private links: LinkInstance[] = [];
  private now: () => Date;

  constructor(registry: OntologyRegistry, opts: { now?: () => Date } = {}) {
    this.registry = registry;
    this.now = opts.now ?? (() => new Date());
  }

  private typeOrThrow(typeId: string) {
    const t = this.registry.getObjectType(typeId);
    if (!t) throw new OntologyValidationError("Unknown object type", [typeId]);
    return t;
  }

  upsert(typeId: string, obj: OntologyObject): OntologyObject {
    const type = this.typeOrThrow(typeId);
    if (type.deprecated) {
      throw new OntologyValidationError("Write rejected", [`object type "${typeId}" is deprecated`]);
    }
    const issues = validateObjectInstance(type, obj);
    if (issues.length) throw new OntologyValidationError(`Invalid ${typeId}`, issues);
    const stored = structuredClone(obj);
    let bucket = this.objects.get(typeId);
    if (!bucket) this.objects.set(typeId, (bucket = new Map()));
    bucket.set(pkString(stored[type.primaryKey]), stored);
    return structuredClone(stored);
  }

  get(typeId: string, id: string): OntologyObject | undefined {
    const o = this.objects.get(typeId)?.get(id);
    return o ? structuredClone(o) : undefined;
  }

  /** Every object of a type, optionally filtered; returned in primary-key order. */
  list(typeId: string, filter: readonly Predicate[] = []): OntologyObject[] {
    this.typeOrThrow(typeId);
    const bucket = this.objects.get(typeId);
    if (!bucket) return [];
    return [...bucket.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, o]) => o)
      .filter((o) => filter.every((p) => matchesPredicate(o, p)))
      .map((o) => structuredClone(o));
  }

  /** Deletes an object and every link touching it. */
  delete(typeId: string, id: string): boolean {
    const removed = this.objects.get(typeId)?.delete(id) ?? false;
    if (removed) {
      this.links = this.links.filter((l) => {
        const lt = this.registry.getLinkType(l.linkType);
        if (!lt) return true;
        return !(
          (lt.sourceType === typeId && l.source === id) ||
          (lt.targetType === typeId && l.target === id)
        );
      });
    }
    return removed;
  }

  link(linkTypeId: string, source: string, target: string): LinkInstance {
    const lt = this.registry.getLinkType(linkTypeId);
    if (!lt) throw new OntologyValidationError("Unknown link type", [linkTypeId]);
    const issues: string[] = [];
    if (!this.objects.get(lt.sourceType)?.has(source)) issues.push(`source ${lt.sourceType} "${source}" not found`);
    if (!this.objects.get(lt.targetType)?.has(target)) issues.push(`target ${lt.targetType} "${target}" not found`);
    const existing = this.links.filter((l) => l.linkType === linkTypeId);
    if (existing.some((l) => l.source === source && l.target === target)) {
      issues.push("link already exists");
    }
    const oneSource = lt.cardinality === "1:1" || lt.cardinality === "1:N";
    const oneTarget = lt.cardinality === "1:1" || lt.cardinality === "N:1";
    if (oneSource && existing.some((l) => l.target === target && l.source !== source)) {
      issues.push(`cardinality ${lt.cardinality}: ${lt.targetType} "${target}" already has a ${lt.sourceType}`);
    }
    if (oneTarget && existing.some((l) => l.source === source && l.target !== target)) {
      issues.push(`cardinality ${lt.cardinality}: ${lt.sourceType} "${source}" already has a ${lt.targetType}`);
    }
    if (issues.length) throw new OntologyValidationError(`Invalid link ${linkTypeId}`, issues);
    const inst: LinkInstance = { linkType: linkTypeId, source, target, createdAt: this.now().toISOString() };
    this.links.push(inst);
    return { ...inst };
  }

  unlink(linkTypeId: string, source: string, target: string): boolean {
    const before = this.links.length;
    this.links = this.links.filter(
      (l) => !(l.linkType === linkTypeId && l.source === source && l.target === target),
    );
    return this.links.length !== before;
  }

  /** Raw link instances, optionally restricted to one link type. */
  listLinks(linkTypeId?: string): LinkInstance[] {
    return this.links.filter((l) => !linkTypeId || l.linkType === linkTypeId).map((l) => ({ ...l }));
  }

  snapshot(): StoreSnapshot {
    const objects: StoreSnapshot["objects"] = {};
    for (const [typeId, bucket] of this.objects) {
      objects[typeId] = Object.fromEntries([...bucket].map(([k, v]) => [k, structuredClone(v)]));
    }
    return { objects, links: this.listLinks() };
  }

  /** Restores from a snapshot, re-validating every object and link. */
  static fromSnapshot(registry: OntologyRegistry, snap: StoreSnapshot, opts: { now?: () => Date } = {}): OntologyStore {
    const store = new OntologyStore(registry, opts);
    for (const [typeId, bucket] of Object.entries(snap.objects)) {
      const type = store.typeOrThrow(typeId);
      for (const [key, obj] of Object.entries(bucket)) {
        const issues = validateObjectInstance(type, obj);
        if (pkString(obj[type.primaryKey]) !== key) issues.push(`primary key mismatch for "${key}"`);
        if (issues.length) throw new OntologyValidationError(`Corrupt snapshot ${typeId}`, issues);
        let b = store.objects.get(typeId);
        if (!b) store.objects.set(typeId, (b = new Map()));
        b.set(key, structuredClone(obj));
      }
    }
    for (const l of snap.links) {
      const created = store.link(l.linkType, l.source, l.target);
      store.links[store.links.length - 1] = { ...created, createdAt: l.createdAt };
    }
    return store;
  }
}
