import { groupAndAggregate, measureProperties, type MetricRow } from "./metrics.ts";
import type { PolicyEngine, Principal } from "./policy.ts";
import type { LinkInstance, OntologyStore } from "./store.ts";
import { OntologyValidationError, type OntologyObject, type Predicate } from "./types.ts";
import { validatePredicates } from "./validation.ts";

// Policy-aware query engine over the ontology store: filtered object search,
// link traversal (neighbours and depth-limited multi-hop paths) and governed
// metric aggregation. Every read goes through the PolicyEngine: rows outside
// the caller's scope are invisible (also as traversal hops), sensitive columns
// are masked, and filtering / grouping / measuring on a column the caller sees
// masked is refused so it cannot be used as an oracle.

export const QUERY_LIMITS = {
  defaultLimit: 50,
  maxLimit: 500,
  defaultDepth: 3,
  maxDepth: 6,
  defaultMaxPaths: 10,
  maxPaths: 100,
  /** Hard cap on partial paths expanded per path query. */
  maxExpansions: 20_000,
} as const;

export interface ObjectRef {
  objectType: string;
  id: string;
}

export type Direction = "out" | "in" | "both";

export interface SearchQuery {
  objectType: string;
  filter?: readonly Predicate[];
  orderBy?: { property: string; direction?: "asc" | "desc" };
  limit?: number;
  offset?: number;
}

export interface SearchResult {
  objectType: string;
  total: number;
  offset: number;
  objects: OntologyObject[];
  nextOffset?: number;
}

export interface NeighbourQuery {
  from: ObjectRef;
  linkTypes?: readonly string[];
  /** Default "out". Non-directional link types are always walked both ways. */
  direction?: Direction;
  limit?: number;
}

export interface Neighbour {
  linkType: string;
  direction: "out" | "in";
  ref: ObjectRef;
  object: OntologyObject;
}

export interface PathQuery {
  from: ObjectRef;
  to: ObjectRef;
  linkTypes?: readonly string[];
  direction?: Direction;
  maxDepth?: number;
  maxPaths?: number;
}

export interface PathStep {
  linkType: string;
  direction: "out" | "in";
  to: ObjectRef;
}

export interface Path {
  from: ObjectRef;
  steps: PathStep[];
}

export interface PathResult {
  paths: Path[];
  /** True when the expansion cap stopped the search before it was exhaustive. */
  truncated: boolean;
}

export interface AggregateQuery {
  metric: string;
  groupBy?: readonly string[];
  filter?: readonly Predicate[];
}

export interface AggregateResult {
  metric: string;
  unit?: string;
  groupBy: string[];
  rows: MetricRow[];
  /** Rows the caller can read that fed the metric (scope transparency). */
  scopedRows: number;
}

export class QueryDeniedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Query denied: ${reason}`);
    this.name = "QueryDeniedError";
    this.reason = reason;
  }
}

interface Edge {
  linkType: string;
  direction: "out" | "in";
  to: ObjectRef;
}

const SEP = "\u0000";
const keyOf = (r: ObjectRef) => `${r.objectType}${SEP}${r.id}`;

function clampInt(v: number | undefined, def: number, min: number, max: number, name: string): number {
  if (v === undefined) return def;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new OntologyValidationError("Invalid query", [`${name} must be an integer in [${min}, ${max}]`]);
  }
  return v;
}

export function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === "number" && typeof b === "number") {
    // Not `a - b`: that is NaN for equal infinities, which breaks sort consistency.
    if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) ? (Number.isNaN(b) ? 0 : 1) : -1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Adjacency index over link instances, built once per query so traversal is
 * O(degree) per hop instead of scanning every link. Edges are sorted so
 * results are deterministic.
 */
export class LinkIndex {
  private adj = new Map<string, Edge[]>();

  constructor(store: OntologyStore, links: readonly LinkInstance[] = store.listLinks()) {
    for (const l of links) {
      const lt = store.registry.getLinkType(l.linkType);
      if (!lt) continue;
      const src = { objectType: lt.sourceType, id: l.source };
      const tgt = { objectType: lt.targetType, id: l.target };
      this.add(src, { linkType: l.linkType, direction: "out", to: tgt });
      this.add(tgt, { linkType: l.linkType, direction: "in", to: src });
    }
    for (const edges of this.adj.values()) {
      edges.sort(
        (a, b) =>
          compareValues(a.linkType, b.linkType) ||
          compareValues(a.direction, b.direction) ||
          compareValues(a.to.objectType, b.to.objectType) ||
          compareValues(a.to.id, b.to.id),
      );
    }
  }

  private add(from: ObjectRef, e: Edge) {
    const k = keyOf(from);
    let list = this.adj.get(k);
    if (!list) this.adj.set(k, (list = []));
    list.push(e);
  }

  edges(from: ObjectRef): readonly Edge[] {
    return this.adj.get(keyOf(from)) ?? [];
  }
}

export class OntologyQueryEngine {
  readonly store: OntologyStore;
  readonly policies: PolicyEngine;

  constructor(store: OntologyStore, policies: PolicyEngine) {
    this.store = store;
    this.policies = policies;
  }

  private typeOrThrow(typeId: string) {
    const t = this.store.registry.getObjectType(typeId);
    if (!t) throw new OntologyValidationError("Unknown object type", [typeId]);
    return t;
  }

  private requireType(principal: Principal, typeId: string) {
    const t = this.typeOrThrow(typeId);
    const d = this.policies.canAccessType(principal, typeId);
    if (!d.allowed) throw new QueryDeniedError(d.reason);
    return t;
  }

  private refuseMasked(principal: Principal, typeId: string, columns: Iterable<string>, use: string) {
    for (const c of columns) {
      if (this.policies.isMasked(principal, typeId, c)) {
        throw new QueryDeniedError(`${use} on masked column ${typeId}.${c} is not allowed for ${principal.id}`);
      }
    }
  }

  /** Raw object if it exists and the principal may read that row. */
  private readableRaw(principal: Principal, ref: ObjectRef): OntologyObject | undefined {
    if (!this.store.registry.getObjectType(ref.objectType)) return undefined;
    if (!this.policies.canAccessType(principal, ref.objectType).allowed) return undefined;
    const obj = this.store.get(ref.objectType, ref.id);
    if (!obj) return undefined;
    return this.policies.canReadRow(principal, ref.objectType, obj).allowed ? obj : undefined;
  }

  private requireReadable(principal: Principal, ref: ObjectRef, role: string): OntologyObject {
    this.requireType(principal, ref.objectType);
    const obj = this.readableRaw(principal, ref);
    // Missing and out-of-scope look the same so existence does not leak.
    if (!obj) throw new QueryDeniedError(`${role} ${ref.objectType} "${ref.id}" not found or not visible`);
    return obj;
  }

  private checkLinkTypes(linkTypes: readonly string[] | undefined) {
    const issues = (linkTypes ?? []).filter((id) => !this.store.registry.getLinkType(id)).map((id) => `unknown link type "${id}"`);
    if (issues.length) throw new OntologyValidationError("Invalid traversal", issues);
  }

  private edgeAllowed(e: Edge, direction: Direction, linkTypes: readonly string[] | undefined): boolean {
    if (linkTypes?.length && !linkTypes.includes(e.linkType)) return false;
    const lt = this.store.registry.getLinkType(e.linkType);
    if (!lt) return false;
    if (!lt.directional || direction === "both") return true;
    return e.direction === direction;
  }

  /** Filtered, ordered, paginated search over objects the principal can read. */
  search(principal: Principal, q: SearchQuery): SearchResult {
    const type = this.requireType(principal, q.objectType);
    const issues = validatePredicates(type, q.filter);
    if (q.orderBy && !Object.hasOwn(type.properties, q.orderBy.property)) {
      issues.push(`orderBy property "${q.orderBy.property}" not on ${type.id}`);
    }
    if (q.orderBy?.direction && q.orderBy.direction !== "asc" && q.orderBy.direction !== "desc") {
      issues.push(`orderBy direction must be asc or desc`);
    }
    if (issues.length) throw new OntologyValidationError(`Invalid search on ${type.id}`, issues);
    const limit = clampInt(q.limit, QUERY_LIMITS.defaultLimit, 1, QUERY_LIMITS.maxLimit, "limit");
    const offset = clampInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    const touched = new Set((q.filter ?? []).map((p) => p.property));
    if (q.orderBy) touched.add(q.orderBy.property);
    this.refuseMasked(principal, type.id, touched, "filter/order");

    let rows = this.store
      .list(type.id, q.filter ?? [])
      .filter((o) => this.policies.canReadRow(principal, type.id, o).allowed);
    if (q.orderBy) {
      const { property } = q.orderBy;
      const sign = q.orderBy.direction === "desc" ? -1 : 1;
      rows = rows
        .map((o, i) => ({ o, i }))
        .sort((a, b) => sign * compareValues(a.o[property], b.o[property]) || a.i - b.i)
        .map(({ o }) => o);
    }
    const page = rows.slice(offset, offset + limit).map((o) => this.policies.redact(principal, type.id, o));
    return {
      objectType: type.id,
      total: rows.length,
      offset,
      objects: page,
      ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}),
    };
  }

  /** One object by primary key, redacted; denied if missing or out of scope. */
  get(principal: Principal, ref: ObjectRef): OntologyObject {
    const obj = this.requireReadable(principal, ref, "object");
    return this.policies.redact(principal, ref.objectType, obj);
  }

  /** Directly linked objects the principal can read. */
  neighbours(principal: Principal, q: NeighbourQuery): Neighbour[] {
    this.requireReadable(principal, q.from, "start");
    this.checkLinkTypes(q.linkTypes);
    const direction = q.direction ?? "out";
    const limit = clampInt(q.limit, QUERY_LIMITS.defaultLimit, 1, QUERY_LIMITS.maxLimit, "limit");
    const index = new LinkIndex(this.store);
    const out: Neighbour[] = [];
    for (const e of index.edges(q.from)) {
      if (!this.edgeAllowed(e, direction, q.linkTypes)) continue;
      const obj = this.readableRaw(principal, e.to);
      if (!obj) continue;
      out.push({
        linkType: e.linkType,
        direction: e.direction,
        ref: { ...e.to },
        object: this.policies.redact(principal, e.to.objectType, obj),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Simple paths (no repeated object) from `from` to `to` up to maxDepth hops,
   * shortest first. Hops through rows the principal cannot read are skipped.
   */
  paths(principal: Principal, q: PathQuery): PathResult {
    this.requireReadable(principal, q.from, "start");
    this.requireReadable(principal, q.to, "target");
    this.checkLinkTypes(q.linkTypes);
    const direction = q.direction ?? "both";
    const maxDepth = clampInt(q.maxDepth, QUERY_LIMITS.defaultDepth, 1, QUERY_LIMITS.maxDepth, "maxDepth");
    const maxPaths = clampInt(q.maxPaths, QUERY_LIMITS.defaultMaxPaths, 1, QUERY_LIMITS.maxPaths, "maxPaths");
    const index = new LinkIndex(this.store);
    const targetKey = keyOf(q.to);
    const visible = new Map<string, boolean>();
    const canSee = (r: ObjectRef) => {
      const k = keyOf(r);
      let v = visible.get(k);
      if (v === undefined) visible.set(k, (v = this.readableRaw(principal, r) !== undefined));
      return v;
    };

    type Partial = { at: ObjectRef; steps: PathStep[]; seen: Set<string> };
    let frontier: Partial[] = [{ at: q.from, steps: [], seen: new Set([keyOf(q.from)]) }];
    const found: Path[] = [];
    let expansions = 0;
    let truncated = false;
    if (keyOf(q.from) === targetKey) found.push({ from: { ...q.from }, steps: [] });

    for (let depth = 1; depth <= maxDepth && frontier.length && found.length < maxPaths; depth++) {
      const next: Partial[] = [];
      outer: for (const p of frontier) {
        for (const e of index.edges(p.at)) {
          if (++expansions > QUERY_LIMITS.maxExpansions) {
            truncated = true;
            break outer;
          }
          if (!this.edgeAllowed(e, direction, q.linkTypes)) continue;
          const k = keyOf(e.to);
          if (p.seen.has(k) || !canSee(e.to)) continue;
          const steps = [...p.steps, { linkType: e.linkType, direction: e.direction, to: { ...e.to } }];
          if (k === targetKey) {
            found.push({ from: { ...q.from }, steps });
            if (found.length >= maxPaths) break outer;
            continue;
          }
          if (depth < maxDepth) next.push({ at: e.to, steps, seen: new Set([...p.seen, k]) });
        }
      }
      frontier = next;
      if (truncated) break;
    }
    return { paths: found, truncated };
  }

  /**
   * Governed metric over the rows the principal can read. The computation is
   * the metric's canonical one; callers may only narrow and group it.
   */
  aggregate(principal: Principal, q: AggregateQuery): AggregateResult {
    const def = this.store.registry.getMetric(q.metric);
    if (!def) throw new OntologyValidationError("Unknown metric", [q.metric]);
    const type = this.requireType(principal, def.objectType);
    const groupBy = [...(q.groupBy ?? [])];
    const issues = validatePredicates(type, q.filter);
    for (const g of groupBy) if (!Object.hasOwn(type.properties, g)) issues.push(`groupBy property "${g}" not on ${type.id}`);
    if (new Set(groupBy).size !== groupBy.length) issues.push("groupBy properties must be unique");
    if (issues.length) throw new OntologyValidationError(`Invalid query for metric ${def.id}`, issues);
    this.refuseMasked(principal, type.id, groupBy, "groupBy");
    this.refuseMasked(principal, type.id, (q.filter ?? []).map((p) => p.property), "filter");
    this.refuseMasked(principal, type.id, measureProperties(def), `metric ${def.id}`);

    const objs = this.store
      .list(type.id, [...(def.filter ?? []), ...(q.filter ?? [])])
      .filter((o) => this.policies.canReadRow(principal, type.id, o).allowed);
    return {
      metric: def.id,
      ...(def.unit ? { unit: def.unit } : {}),
      groupBy,
      rows: groupAndAggregate(def, objs, groupBy),
      scopedRows: objs.length,
    };
  }
}
