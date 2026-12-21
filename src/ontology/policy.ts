import type { OntologyRegistry } from "./registry.ts";
import { OntologyValidationError, type OntologyObject } from "./types.ts";

// Declarative RBAC/ABAC policies for the ontology. Policies are plain JSON so
// they can be persisted, reviewed and shown to agents. Evaluation is
// deny-by-default: a principal sees an object type only when some rule grants
// one of its roles, rows are limited by attribute bindings, and columns marked
// `sensitive` in the schema are masked unless a rule explicitly unmasks them.

export interface Principal {
  id: string;
  roles: readonly string[];
  /** ABAC attributes, e.g. { account_id: "a1" } for a trader session. */
  attributes?: Record<string, string>;
}

/** Row filter: object[property] must equal principal.attributes[attribute]. */
export interface RowBinding {
  property: string;
  attribute: string;
}

export interface ObjectPolicyRule {
  objectType: string;
  roles: readonly string[];
  /** Absent/empty = all rows. All bindings must hold (AND). */
  rows?: readonly RowBinding[];
  /** Sensitive columns these roles may see unmasked; "*" = all. */
  unmask?: readonly string[];
}

export interface PolicySet {
  objects: readonly ObjectPolicyRule[];
}

export type Decision = { allowed: true } | { allowed: false; reason: string };

export const MASK = "***";

export function validatePolicySet(registry: OntologyRegistry, set: PolicySet): string[] {
  const issues: string[] = [];
  if (!set || !Array.isArray(set.objects)) return ["policy set must have an objects array"];
  set.objects.forEach((r, i) => {
    const t = registry.getObjectType(r.objectType);
    if (!t) {
      issues.push(`rule ${i}: unknown object type "${r.objectType}"`);
      return;
    }
    if (!Array.isArray(r.roles) || r.roles.length === 0) issues.push(`rule ${i}: roles must be non-empty`);
    for (const b of r.rows ?? []) {
      if (!Object.hasOwn(t.properties, b.property)) issues.push(`rule ${i}: unknown row property "${b.property}"`);
      if (!b.attribute) issues.push(`rule ${i}: row binding needs an attribute`);
    }
    for (const c of r.unmask ?? []) {
      if (c !== "*" && !Object.hasOwn(t.properties, c)) issues.push(`rule ${i}: unknown unmask column "${c}"`);
    }
  });
  return issues;
}

export class PolicyEngine {
  readonly registry: OntologyRegistry;
  private rules: ObjectPolicyRule[];

  constructor(registry: OntologyRegistry, set: PolicySet) {
    const issues = validatePolicySet(registry, set);
    if (issues.length) throw new OntologyValidationError("Invalid policy set", issues);
    this.registry = registry;
    this.rules = structuredClone([...set.objects]);
  }

  private rulesFor(principal: Principal, objectType: string): ObjectPolicyRule[] {
    return this.rules.filter((r) => r.objectType === objectType && r.roles.some((role) => principal.roles.includes(role)));
  }

  canAccessType(principal: Principal, objectType: string): Decision {
    return this.rulesFor(principal, objectType).length
      ? { allowed: true }
      : { allowed: false, reason: `no role of ${principal.id} may access ${objectType}` };
  }

  /** Row-level check: some applicable rule's bindings all hold for this object. */
  canReadRow(principal: Principal, objectType: string, obj: OntologyObject): Decision {
    const rules = this.rulesFor(principal, objectType);
    if (!rules.length) return { allowed: false, reason: `no role of ${principal.id} may access ${objectType}` };
    const ok = rules.some((r) =>
      (r.rows ?? []).every((b) => {
        const attrs = principal.attributes;
        const attr = attrs && Object.hasOwn(attrs, b.attribute) ? attrs[b.attribute] : undefined;
        return attr !== undefined && obj[b.property] === attr;
      }),
    );
    return ok ? { allowed: true } : { allowed: false, reason: `row outside ${principal.id}'s scope on ${objectType}` };
  }

  /** True when `column` is a sensitive property this principal sees masked. */
  isMasked(principal: Principal, objectType: string, column: string): boolean {
    const props = this.registry.getObjectType(objectType)?.properties;
    const def = props && Object.hasOwn(props, column) ? props[column] : undefined;
    if (!def?.sensitive) return false;
    for (const r of this.rulesFor(principal, objectType)) {
      if ((r.unmask ?? []).some((c) => c === "*" || c === column)) return false;
    }
    return true;
  }

  /** Column-level masking of `sensitive` properties. */
  redact(principal: Principal, objectType: string, obj: OntologyObject): OntologyObject {
    const type = this.registry.getObjectType(objectType);
    if (!type) throw new OntologyValidationError("Unknown object type", [objectType]);
    const unmasked = new Set<string>();
    for (const r of this.rulesFor(principal, objectType)) for (const c of r.unmask ?? []) unmasked.add(c);
    const out: OntologyObject = { ...obj };
    for (const [name, def] of Object.entries(type.properties)) {
      if (def.sensitive && Object.hasOwn(out, name) && !unmasked.has("*") && !unmasked.has(name)) out[name] = MASK;
    }
    return out;
  }

  /** Filters rows and masks columns in one step (what agents should call). */
  readable(principal: Principal, objectType: string, rows: readonly OntologyObject[]): OntologyObject[] {
    return rows
      .filter((o) => this.canReadRow(principal, objectType, o).allowed)
      .map((o) => this.redact(principal, objectType, o));
  }

  snapshot(): PolicySet {
    return { objects: structuredClone(this.rules) };
  }
}

/** Default exchange policies: traders see their own rows, ops/risk see all. */
export const EXCHANGE_POLICIES: PolicySet = {
  objects: [
    { objectType: "Asset", roles: ["trader", "ops", "risk", "agent"] },
    { objectType: "Account", roles: ["trader"], rows: [{ property: "account_id", attribute: "account_id" }], unmask: ["email"] },
    { objectType: "Account", roles: ["ops", "risk"], unmask: ["*"] },
    { objectType: "Account", roles: ["agent"] },
    { objectType: "Order", roles: ["trader"], rows: [{ property: "account_id", attribute: "account_id" }] },
    { objectType: "Order", roles: ["ops", "risk", "agent"] },
    { objectType: "Trade", roles: ["trader"], rows: [{ property: "account_id", attribute: "account_id" }] },
    { objectType: "Trade", roles: ["ops", "risk", "agent"] },
    { objectType: "Wallet", roles: ["ops", "risk"], unmask: ["*"] },
    { objectType: "Wallet", roles: ["agent"] },
    { objectType: "LedgerEntry", roles: ["ops", "risk"] },
  ],
};
