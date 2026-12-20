import type {
  LinkTypeDefinition,
  MetricDefinition,
  ObjectTypeDefinition,
  OntologyObject,
  Predicate,
  PropertyDefinition,
  PropertyType,
} from "./types.ts";

const TYPE_ID = /^[A-Z][A-Za-z0-9]{0,63}$/;
const SNAKE_ID = /^[a-z][a-z0-9_]{0,63}$/;
const PROPERTY_TYPES: readonly PropertyType[] = [
  "string",
  "number",
  "integer",
  "boolean",
  "datetime",
  "json",
];
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const FILTER_OPS = new Set(["eq", "neq", "in", "gt", "gte", "lt", "lte", "contains"]);
const AGGREGATIONS = new Set(["sum", "count", "avg", "min", "max", "count_distinct"]);
const CARDINALITIES = new Set(["1:1", "1:N", "N:1", "N:M"]);

/** Own-property check; `in` would accept inherited keys like "constructor". */
export function hasOwnProperty(props: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(props, name);
}

export function validateObjectTypeShape(def: ObjectTypeDefinition): string[] {
  const issues: string[] = [];
  if (typeof def.id !== "string" || !TYPE_ID.test(def.id)) {
    issues.push("id must be PascalCase alphanumeric (max 64)");
  }
  if (typeof def.displayName !== "string" || def.displayName.trim() === "") {
    issues.push("displayName is required");
  }
  const props = def.properties ?? {};
  const names = Object.keys(props);
  if (names.length === 0) issues.push("at least one property is required");
  for (const name of names) {
    if (!SNAKE_ID.test(name) && !/^[a-z][A-Za-z0-9]{0,63}$/.test(name)) {
      issues.push(`property "${name}" must be snake_case or camelCase`);
    }
    const p = props[name];
    if (!p || !PROPERTY_TYPES.includes(p.type)) {
      issues.push(`property "${name}" has unknown type`);
      continue;
    }
    if (p.enum && (p.type !== "string" || p.enum.length === 0)) {
      issues.push(`property "${name}" enum is only allowed on non-empty string properties`);
    }
  }
  if (typeof def.primaryKey !== "string" || !hasOwnProperty(props, def.primaryKey)) {
    issues.push("primaryKey must name a declared property");
  } else {
    const pk = props[def.primaryKey];
    if (pk && pk.type !== "string" && pk.type !== "integer") {
      issues.push("primaryKey must be a string or integer property");
    }
  }
  return issues;
}

export function validateLinkTypeShape(
  def: LinkTypeDefinition,
  hasType: (id: string) => boolean,
): string[] {
  const issues: string[] = [];
  if (typeof def.id !== "string" || !SNAKE_ID.test(def.id)) {
    issues.push("link id must be snake_case");
  }
  if (!def.displayName || def.displayName.trim() === "") issues.push("displayName is required");
  if (!hasType(def.sourceType)) issues.push(`unknown sourceType "${def.sourceType}"`);
  if (!hasType(def.targetType)) issues.push(`unknown targetType "${def.targetType}"`);
  if (!CARDINALITIES.has(def.cardinality)) issues.push("cardinality must be 1:1, 1:N, N:1 or N:M");
  if (typeof def.directional !== "boolean") issues.push("directional must be a boolean");
  return issues;
}

function measureProps(m: MetricDefinition["measure"]): string[] {
  if (m === undefined) return [];
  return typeof m === "string" ? [m] : [...m.multiply];
}

export function validatePredicates(
  type: ObjectTypeDefinition,
  filter: readonly Predicate[] | undefined,
): string[] {
  const issues: string[] = [];
  for (const p of filter ?? []) {
    if (!hasOwnProperty(type.properties, p.property)) {
      issues.push(`filter property "${p.property}" not on ${type.id}`);
    }
    if (!FILTER_OPS.has(p.op)) issues.push(`filter op "${String(p.op)}" unsupported`);
    if (p.op === "in" && !Array.isArray(p.value)) issues.push(`"in" filter on "${p.property}" needs an array`);
  }
  return issues;
}

export function validateMetricShape(
  def: MetricDefinition,
  getType: (id: string) => ObjectTypeDefinition | undefined,
): string[] {
  const issues: string[] = [];
  if (typeof def.id !== "string" || !SNAKE_ID.test(def.id)) issues.push("metric id must be snake_case");
  if (!def.description || def.description.trim() === "") {
    issues.push("description is required (governed metrics are documented)");
  }
  if (!AGGREGATIONS.has(def.aggregation)) issues.push("unknown aggregation");
  const type = getType(def.objectType);
  if (!type) {
    issues.push(`unknown objectType "${def.objectType}"`);
    return issues;
  }
  if (type.deprecated) issues.push(`objectType "${def.objectType}" is deprecated`);
  const props = measureProps(def.measure);
  if (def.aggregation === "count") {
    if (def.measure !== undefined) issues.push("count metrics take no measure");
  } else if (props.length === 0) {
    issues.push(`${def.aggregation} metrics need a measure`);
  }
  for (const name of props) {
    const p = hasOwnProperty(type.properties, name) ? type.properties[name] : undefined;
    if (!p) {
      issues.push(`measure property "${name}" not on ${type.id}`);
    } else if (
      def.aggregation !== "count_distinct" &&
      p.type !== "number" &&
      p.type !== "integer"
    ) {
      issues.push(`measure property "${name}" must be numeric`);
    }
  }
  issues.push(...validatePredicates(type, def.filter));
  return issues;
}

function checkValue(name: string, def: PropertyDefinition, value: unknown): string | null {
  switch (def.type) {
    case "string":
      if (typeof value !== "string") return `"${name}" must be a string`;
      if (def.enum && !def.enum.includes(value)) {
        return `"${name}" must be one of ${def.enum.join(", ")}`;
      }
      return null;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `"${name}" must be a finite number`;
    case "integer":
      return Number.isSafeInteger(value) ? null : `"${name}" must be a safe integer`;
    case "boolean":
      return typeof value === "boolean" ? null : `"${name}" must be a boolean`;
    case "datetime":
      return typeof value === "string" && ISO_DATETIME.test(value) && !Number.isNaN(Date.parse(value))
        ? null
        : `"${name}" must be an ISO-8601 datetime`;
    case "json":
      try {
        JSON.stringify(value);
        return null;
      } catch {
        return `"${name}" must be JSON-serialisable`;
      }
  }
}

/** Validates an object instance against its type (used on every write). */
export function validateObjectInstance(type: ObjectTypeDefinition, obj: OntologyObject): string[] {
  const issues: string[] = [];
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return ["object must be a plain object"];
  for (const key of Object.keys(obj)) {
    if (!hasOwnProperty(type.properties, key)) issues.push(`unknown property "${key}" for ${type.id}`);
  }
  for (const [name, def] of Object.entries(type.properties)) {
    const value = obj[name];
    const required = def.required || name === type.primaryKey;
    if (value === undefined || value === null) {
      if (required) issues.push(`"${name}" is required`);
      continue;
    }
    const err = checkValue(name, def, value);
    if (err) issues.push(err);
  }
  return issues;
}
