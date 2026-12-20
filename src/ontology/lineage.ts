// Lineage and provenance graph for the Cumulus Exchange ontology.
//
// Nodes are upstream sources (tables, feeds), transformations, ontology
// object types, their fields (column-level lineage), link types, governed
// metrics and downstream consumers (agents, API routes, dashboards). Edges
// point in the direction data flows, so "downstream of X" is everything that
// would be affected if X changed. The graph is kept acyclic, every node and
// edge carries an audit timestamp, and it serialises to plain JSON.

import type { OntologyRegistry } from "./registry.ts";
import { OntologyValidationError, type MetricDefinition } from "./types.ts";
import { hasOwnProperty } from "./validation.ts";

export type LineageNodeKind =
  | "source"
  | "transformation"
  | "object_type"
  | "field"
  | "link_type"
  | "metric"
  | "consumer";

/** contains: object_type -> its field. Everything else is a data-flow edge. */
export type LineageEdgeKind = "contains" | "feeds" | "derives" | "reads";

export interface LineageNode {
  id: string;
  kind: LineageNodeKind;
  label: string;
  /** Registry id this node stands for (object type, metric or link type id). */
  ref?: string;
  /** For field nodes: the owning object type and property. */
  objectType?: string;
  property?: string;
  metadata?: Record<string, string>;
  createdAt: string;
}

export interface LineageEdge {
  from: string;
  to: string;
  kind: LineageEdgeKind;
  /** Optional description of the transformation/expression on this edge. */
  note?: string;
  recordedAt: string;
}

export interface LineageSnapshot {
  nodes: LineageNode[];
  edges: LineageEdge[];
}

export interface ImpactEntry {
  node: LineageNode;
  /** Number of hops from the starting node. */
  depth: number;
  /** One shortest path of node ids from the start node to this node. */
  path: string[];
}

export const lineageId = {
  source: (name: string) => `source:${name}`,
  transformation: (name: string) => `transform:${name}`,
  objectType: (id: string) => `object:${id}`,
  field: (objectType: string, property: string) => `field:${objectType}.${property}`,
  linkType: (id: string) => `link:${id}`,
  metric: (id: string) => `metric:${id}`,
  consumer: (name: string) => `consumer:${name}`,
};

const ID_RE = /^(source|transform|object|field|link|metric|consumer):[A-Za-z0-9_.\-/]+$/;
const KIND_PREFIX: Record<LineageNodeKind, string> = {
  source: "source",
  transformation: "transform",
  object_type: "object",
  field: "field",
  link_type: "link",
  metric: "metric",
  consumer: "consumer",
};

/** Which node kinds an edge may connect, keyed by source kind. */
const ALLOWED_TARGETS: Record<LineageNodeKind, readonly LineageNodeKind[]> = {
  source: ["transformation", "object_type", "field"],
  transformation: ["transformation", "object_type", "field", "metric"],
  object_type: ["field", "link_type", "metric", "transformation", "consumer"],
  field: ["field", "metric", "transformation", "consumer"],
  link_type: ["metric", "transformation", "consumer"],
  metric: ["metric", "consumer"],
  consumer: [],
};

function metricFields(m: MetricDefinition): string[] {
  const out = new Set<string>();
  if (typeof m.measure === "string") out.add(m.measure);
  else if (m.measure) for (const p of m.measure.multiply) out.add(p);
  for (const p of m.filter ?? []) out.add(p.property);
  return [...out].sort();
}

export class LineageGraph {
  private nodes = new Map<string, LineageNode>();
  private edges: LineageEdge[] = [];
  private out = new Map<string, LineageEdge[]>();
  private inc = new Map<string, LineageEdge[]>();
  private registry?: OntologyRegistry;
  private now: () => Date;

  constructor(opts: { registry?: OntologyRegistry; now?: () => Date } = {}) {
    this.registry = opts.registry;
    this.now = opts.now ?? (() => new Date());
  }

  /** Adds a node, or returns the existing one if the same id/kind is re-added. */
  addNode(input: Omit<LineageNode, "createdAt"> & { createdAt?: string }): LineageNode {
    const issues: string[] = [];
    if (!ID_RE.test(input.id)) issues.push(`invalid node id "${input.id}"`);
    else if (!input.id.startsWith(`${KIND_PREFIX[input.kind]}:`)) {
      issues.push(`node id "${input.id}" does not match kind "${input.kind}"`);
    }
    if (!input.label) issues.push("label is required");
    if (input.kind === "field" && (!input.objectType || !input.property)) {
      issues.push("field nodes need objectType and property");
    }
    if (this.registry) {
      if (input.kind === "object_type" && !this.registry.getObjectType(input.ref ?? "")) {
        issues.push(`object type "${input.ref}" is not registered`);
      }
      if (input.kind === "field") {
        const t = this.registry.getObjectType(input.objectType ?? "");
        if (!t) issues.push(`object type "${input.objectType}" is not registered`);
        else if (!hasOwnProperty(t.properties, input.property!)) {
          issues.push(`property "${input.property}" is not on ${input.objectType}`);
        }
      }
      if (input.kind === "metric" && !this.registry.getMetric(input.ref ?? "")) {
        issues.push(`metric "${input.ref}" is not registered`);
      }
      if (input.kind === "link_type" && !this.registry.getLinkType(input.ref ?? "")) {
        issues.push(`link type "${input.ref}" is not registered`);
      }
    }
    const existing = this.nodes.get(input.id);
    if (existing && existing.kind !== input.kind) {
      issues.push(`node "${input.id}" already exists as ${existing.kind}`);
    }
    if (issues.length) throw new OntologyValidationError("Invalid lineage node", issues);
    if (existing) return { ...existing };
    const node: LineageNode = Object.freeze({
      ...structuredClone(input),
      createdAt: input.createdAt ?? this.now().toISOString(),
    });
    this.nodes.set(node.id, node);
    return { ...node };
  }

  /** Adds a directed edge; rejects unknown nodes, disallowed kinds and cycles. Idempotent. */
  addEdge(from: string, to: string, kind: LineageEdgeKind, opts: { note?: string; recordedAt?: string } = {}): LineageEdge {
    const a = this.nodes.get(from);
    const b = this.nodes.get(to);
    const issues: string[] = [];
    if (!a) issues.push(`unknown node "${from}"`);
    if (!b) issues.push(`unknown node "${to}"`);
    if (a && b) {
      if (from === to) issues.push("self-loop");
      if (!ALLOWED_TARGETS[a.kind].includes(b.kind)) issues.push(`${a.kind} cannot flow into ${b.kind}`);
      if (kind === "contains") {
        if (a.kind !== "object_type" || b.kind !== "field" || b.objectType !== a.ref) {
          issues.push("contains edges go from an object type to one of its own fields");
        }
      } else if (a.kind === "object_type" && b.kind === "field" && b.objectType === a.ref) {
        issues.push("use a contains edge between an object type and its own field");
      }
      if (!issues.length && this.reachable(to, from)) issues.push(`edge ${from} -> ${to} would create a cycle`);
    }
    if (issues.length) throw new OntologyValidationError("Invalid lineage edge", issues);
    const dup = (this.out.get(from) ?? []).find((e) => e.to === to && e.kind === kind);
    if (dup) return { ...dup };
    const edge: LineageEdge = Object.freeze({
      from,
      to,
      kind,
      ...(opts.note ? { note: opts.note } : {}),
      recordedAt: opts.recordedAt ?? this.now().toISOString(),
    });
    this.edges.push(edge);
    (this.out.get(from) ?? this.out.set(from, []).get(from)!).push(edge);
    (this.inc.get(to) ?? this.inc.set(to, []).get(to)!).push(edge);
    return { ...edge };
  }

  private reachable(start: string, goal: string): boolean {
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === goal) return true;
      for (const e of this.out.get(cur) ?? []) {
        if (!seen.has(e.to)) {
          seen.add(e.to);
          stack.push(e.to);
        }
      }
    }
    return false;
  }

  getNode(id: string): LineageNode | undefined {
    const n = this.nodes.get(id);
    return n ? { ...n } : undefined;
  }

  listNodes(kind?: LineageNodeKind): LineageNode[] {
    return [...this.nodes.values()]
      .filter((n) => !kind || n.kind === kind)
      .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
      .map((n) => ({ ...n }));
  }

  listEdges(): LineageEdge[] {
    return this.edges.map((e) => ({ ...e }));
  }

  private walk(start: string, dir: "down" | "up", maxDepth: number): ImpactEntry[] {
    if (!this.nodes.has(start)) throw new OntologyValidationError("Unknown lineage node", [start]);
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      throw new OntologyValidationError("Invalid depth", [`maxDepth must be a positive integer`]);
    }
    const index = dir === "down" ? this.out : this.inc;
    const paths = new Map<string, string[]>([[start, [start]]]);
    let frontier = [start];
    const result: ImpactEntry[] = [];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next: string[] = [];
      for (const cur of frontier) {
        const edges = [...(index.get(cur) ?? [])].sort((x, y) => {
          const a = dir === "down" ? x.to : x.from;
          const b = dir === "down" ? y.to : y.from;
          return a < b ? -1 : a > b ? 1 : 0;
        });
        for (const e of edges) {
          const id = dir === "down" ? e.to : e.from;
          if (paths.has(id)) continue;
          const path = [...paths.get(cur)!, id];
          paths.set(id, path);
          next.push(id);
          result.push({ node: { ...this.nodes.get(id)! }, depth, path });
        }
      }
      frontier = next;
    }
    return result;
  }

  /**
   * Impact analysis: everything downstream of a node (breadth-first, each
   * node once, at its shortest distance). For an object type this includes
   * its fields and everything depending on them.
   */
  impactOf(id: string, opts: { maxDepth?: number; kinds?: readonly LineageNodeKind[] } = {}): ImpactEntry[] {
    const all = this.walk(id, "down", opts.maxDepth ?? 32);
    return opts.kinds ? all.filter((e) => opts.kinds!.includes(e.node.kind)) : all;
  }

  /** Provenance: everything upstream of a node. Containment edges are not followed upward from fields. */
  upstreamOf(id: string, opts: { maxDepth?: number; kinds?: readonly LineageNodeKind[] } = {}): ImpactEntry[] {
    const all = this.walk(id, "up", opts.maxDepth ?? 32);
    return opts.kinds ? all.filter((e) => opts.kinds!.includes(e.node.kind)) : all;
  }

  /** Consumers (agents, routes, dashboards) affected if a node changes. */
  affectedConsumers(id: string): LineageNode[] {
    return this.impactOf(id, { kinds: ["consumer"] }).map((e) => e.node);
  }

  /**
   * Adds object types, fields, link types and metrics from the registry
   * with containment, link-endpoint and metric-input edges. Idempotent, so
   * it can be re-run after schema changes to pick up new fields/metrics.
   */
  syncFromRegistry(registry: OntologyRegistry = this.registry!): this {
    if (!registry) throw new OntologyValidationError("No registry", ["syncFromRegistry needs a registry"]);
    for (const t of registry.listObjectTypes({ includeDeprecated: true })) {
      const oid = lineageId.objectType(t.id);
      this.addNode({ id: oid, kind: "object_type", label: t.displayName, ref: t.id });
      for (const prop of Object.keys(t.properties).sort()) {
        const fid = lineageId.field(t.id, prop);
        this.addNode({ id: fid, kind: "field", label: `${t.id}.${prop}`, objectType: t.id, property: prop });
        this.addEdge(oid, fid, "contains");
      }
    }
    for (const lt of registry.listLinkTypes()) {
      const lid = lineageId.linkType(lt.id);
      this.addNode({ id: lid, kind: "link_type", label: lt.displayName, ref: lt.id });
      this.addEdge(lineageId.objectType(lt.sourceType), lid, "feeds");
      if (lt.targetType !== lt.sourceType) this.addEdge(lineageId.objectType(lt.targetType), lid, "feeds");
    }
    for (const m of registry.listMetrics()) {
      const mid = lineageId.metric(m.id);
      this.addNode({ id: mid, kind: "metric", label: m.displayName, ref: m.id });
      const fields = metricFields(m);
      // count metrics without a filter depend on the object's existence only.
      if (fields.length === 0) this.addEdge(lineageId.objectType(m.objectType), mid, "derives", { note: m.aggregation });
      for (const f of fields) {
        this.addEdge(lineageId.field(m.objectType, f), mid, "derives", { note: m.aggregation });
      }
    }
    return this;
  }

  snapshot(): LineageSnapshot {
    return { nodes: this.listNodes(), edges: this.listEdges() };
  }

  /** Restores a graph, re-validating every node and edge (including acyclicity). */
  static fromSnapshot(snap: LineageSnapshot, opts: { registry?: OntologyRegistry; now?: () => Date } = {}): LineageGraph {
    const g = new LineageGraph(opts);
    for (const n of snap.nodes) g.addNode(n);
    for (const e of snap.edges) g.addEdge(e.from, e.to, e.kind, { note: e.note, recordedAt: e.recordedAt });
    return g;
  }
}

/**
 * The exchange's real data flow: matching-engine and settlement feeds land
 * in ontology objects; metrics feed the agent and API consumers.
 */
export function seedExchangeLineage(registry: OntologyRegistry, opts: { now?: () => Date } = {}): LineageGraph {
  const g = new LineageGraph({ registry, now: opts.now }).syncFromRegistry();
  const src = (name: string, label: string) => g.addNode({ id: lineageId.source(name), kind: "source", label }).id;
  const xf = (name: string, label: string) =>
    g.addNode({ id: lineageId.transformation(name), kind: "transformation", label }).id;
  const consumer = (name: string, label: string) =>
    g.addNode({ id: lineageId.consumer(name), kind: "consumer", label }).id;

  const accounts = src("accounts_table", "accounts table");
  const orders = src("order_events", "order event stream");
  const fills = src("matching_engine_fills", "matching-engine fills");
  const ledger = src("settlement_ledger", "settlement ledger");

  const normOrders = xf("normalise_orders", "normalise order events");
  const pnl = xf("compute_trade_pnl", "FIFO realised P&L per fill");

  g.addEdge(accounts, lineageId.objectType("Account"), "feeds");
  g.addEdge(accounts, lineageId.objectType("Wallet"), "feeds");
  g.addEdge(orders, normOrders, "feeds");
  g.addEdge(normOrders, lineageId.objectType("Order"), "feeds");
  g.addEdge(normOrders, lineageId.field("Order", "status"), "derives", { note: "latest event wins" });
  g.addEdge(fills, lineageId.objectType("Trade"), "feeds");
  g.addEdge(fills, lineageId.field("Trade", "price_cents"), "feeds");
  g.addEdge(fills, lineageId.field("Trade", "quantity"), "feeds");
  g.addEdge(fills, pnl, "feeds");
  g.addEdge(pnl, lineageId.field("Trade", "realized_pnl_cents"), "derives");
  g.addEdge(ledger, lineageId.objectType("LedgerEntry"), "feeds");

  const agent = consumer("ontology_agent", "ontology agent tools");
  const api = consumer("ontology_api", "ontology HTTP API");
  const risk = consumer("risk_dashboard", "risk dashboard");
  for (const m of ["volume", "realised_pnl", "open_order_count"]) {
    g.addEdge(lineageId.metric(m), agent, "reads");
    g.addEdge(lineageId.metric(m), api, "reads");
  }
  g.addEdge(lineageId.metric("realised_pnl"), risk, "reads");
  return g;
}
