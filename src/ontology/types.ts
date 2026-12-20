// Core type model for the Cumulus Exchange ontology (Databricks Unity Ontology
// style): Object Types, Link Types and governed Metric Definitions. Everything
// here is plain data so it serialises to JSON for persistence and for the
// agent-facing API without adapters.

export type PropertyType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "datetime"
  | "json";

export interface PropertyDefinition {
  type: PropertyType;
  required?: boolean;
  description?: string;
  /** Allowed values (string properties only). */
  enum?: readonly string[];
  /** Marks the column sensitive; used by column-level policies. */
  sensitive?: boolean;
}

export interface ObjectTypeInput {
  id: string;
  displayName: string;
  description?: string;
  primaryKey: string;
  properties: Record<string, PropertyDefinition | PropertyType>;
  tags?: readonly string[];
  metadata?: Record<string, string>;
}

export interface ObjectTypeDefinition extends Omit<ObjectTypeInput, "properties"> {
  properties: Record<string, PropertyDefinition>;
  /** Monotonic schema version; 1 at registration, +1 on every change. */
  schemaVersion: number;
  deprecated?: { at: string; reason: string; replacedBy?: string };
}

/**
 * Cardinality reads source:target. "1:N" means one source links to many
 * targets but each target has at most one source (Account owns Wallet).
 */
export type Cardinality = "1:1" | "1:N" | "N:1" | "N:M";

export interface LinkTypeDefinition {
  id: string;
  displayName: string;
  description?: string;
  sourceType: string;
  targetType: string;
  cardinality: Cardinality;
  /** Directional links are traversed source->target only unless asked. */
  directional: boolean;
}

export type FilterOp = "eq" | "neq" | "in" | "gt" | "gte" | "lt" | "lte" | "contains";

export interface Predicate {
  property: string;
  op: FilterOp;
  value: unknown;
}

export type Aggregation = "sum" | "count" | "avg" | "min" | "max" | "count_distinct";

/** A measure is a property name or the product of two numeric properties. */
export type Measure = string | { multiply: readonly [string, string] };

export interface MetricDefinition {
  id: string;
  displayName: string;
  description: string;
  objectType: string;
  aggregation: Aggregation;
  /** Required for every aggregation except count. */
  measure?: Measure;
  filter?: readonly Predicate[];
  unit?: string;
  owner?: string;
}

export interface SchemaChange {
  kind: "object_type" | "link_type" | "metric";
  id: string;
  version: number;
  change: "registered" | "updated" | "deprecated";
  at: string;
  detail?: string;
}

export type OntologyObject = Record<string, unknown>;

export class OntologyValidationError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(`${message}: ${issues.join("; ")}`);
    this.name = "OntologyValidationError";
    this.issues = issues;
  }
}
