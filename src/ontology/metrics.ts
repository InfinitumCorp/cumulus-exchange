import type { OntologyStore } from "./store.ts";
import { OntologyValidationError, type MetricDefinition, type OntologyObject, type Predicate } from "./types.ts";
import { validatePredicates } from "./validation.ts";

export interface MetricRow {
  group: Record<string, unknown>;
  value: number | null;
  count: number;
}

export interface MetricResult {
  metric: string;
  unit?: string;
  groupBy: string[];
  rows: MetricRow[];
}

function measureValue(def: MetricDefinition, obj: OntologyObject): unknown {
  const m = def.measure;
  if (m === undefined) return undefined;
  if (typeof m === "string") return obj[m];
  const [a, b] = m.multiply;
  const x = obj[a];
  const y = obj[b];
  return typeof x === "number" && typeof y === "number" ? x * y : undefined;
}

function aggregate(def: MetricDefinition, objs: OntologyObject[]): number | null {
  if (def.aggregation === "count") return objs.length;
  const values = objs.map((o) => measureValue(def, o)).filter((v) => v !== undefined && v !== null);
  if (def.aggregation === "count_distinct") return new Set(values.map((v) => JSON.stringify(v))).size;
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (def.aggregation === "sum") return nums.reduce((s, n) => s + n, 0);
  if (nums.length === 0) return null;
  if (def.aggregation === "avg") return nums.reduce((s, n) => s + n, 0) / nums.length;
  // reduce, not Math.min/max(...nums): spreading huge arrays overflows the call stack.
  if (def.aggregation === "min") return nums.reduce((m, n) => (n < m ? n : m), nums[0]!);
  return nums.reduce((m, n) => (n > m ? n : m), nums[0]!);
}

/**
 * Evaluates a governed metric with its single canonical computation. Callers
 * may narrow it with extra filters and group it by properties of the metric's
 * object type, but can never change how the metric itself is computed.
 */
export function computeMetric(
  store: OntologyStore,
  metricId: string,
  opts: { groupBy?: readonly string[]; filter?: readonly Predicate[] } = {},
): MetricResult {
  const def = store.registry.getMetric(metricId);
  if (!def) throw new OntologyValidationError("Unknown metric", [metricId]);
  const type = store.registry.getObjectType(def.objectType);
  if (!type) throw new OntologyValidationError("Unknown object type", [def.objectType]);
  const groupBy = [...(opts.groupBy ?? [])];
  const issues = validatePredicates(type, opts.filter);
  for (const g of groupBy) if (!Object.hasOwn(type.properties, g)) issues.push(`groupBy property "${g}" not on ${type.id}`);
  if (issues.length) throw new OntologyValidationError(`Invalid query for metric ${metricId}`, issues);

  const objs = store.list(def.objectType, [...(def.filter ?? []), ...(opts.filter ?? [])]);
  return { metric: def.id, ...(def.unit ? { unit: def.unit } : {}), groupBy, rows: groupAndAggregate(def, objs, groupBy) };
}

/**
 * The canonical grouping + aggregation step shared by computeMetric and the
 * policy-aware query engine. `objs` must already satisfy the metric filter.
 */
export function groupAndAggregate(
  def: MetricDefinition,
  objs: readonly OntologyObject[],
  groupBy: readonly string[],
): MetricRow[] {
  const groups = new Map<string, { group: Record<string, unknown>; objs: OntologyObject[] }>();
  for (const o of objs) {
    const group = Object.fromEntries(groupBy.map((g) => [g, o[g] ?? null]));
    const key = JSON.stringify(groupBy.map((g) => o[g] ?? null));
    let entry = groups.get(key);
    if (!entry) groups.set(key, (entry = { group, objs: [] }));
    entry.objs.push(o);
  }
  if (groupBy.length === 0 && groups.size === 0) groups.set("[]", { group: {}, objs: [] });
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, g]) => ({ group: g.group, value: aggregate(def, g.objs), count: g.objs.length }));
}

/** Property names a metric reads to compute its value. */
export function measureProperties(def: MetricDefinition): string[] {
  const m = def.measure;
  if (m === undefined) return [];
  return typeof m === "string" ? [m] : [...m.multiply];
}
