import { createHash } from "node:crypto";
import { AuditLog, type AuditEntry } from "./audit.ts";
import { canonicalJson } from "./persistence.ts";
import type { PolicyEngine, Principal } from "./policy.ts";
import type { OntologyStore } from "./store.ts";
import { OPEN_ORDER_STATUSES } from "./seed.ts";
import {
  OntologyValidationError,
  type ObjectTypeDefinition,
  type OntologyObject,
  type PropertyDefinition,
} from "./types.ts";
import { validateObjectInstance } from "./validation.ts";

// Governed Action Types. An action is declared once (typed parameters, the
// Object Type it acts on, which roles may plan and which may commit, the
// pre-conditions it enforces) and every invocation goes through the same
// pipeline: RBAC -> parameter validation -> pre-conditions -> row-level
// policy on the subject object -> plan. Dry-run is the default and returns
// the planned change plus a planHash; a commit must quote that planHash, so
// nothing is written without a prior dry run against the same state. Every
// invocation, including denials, is appended to the hash-chained audit log.
//
// These actions only change ontology records. They never move money or touch
// the matching engine; wiring to real order entry is a separate, reviewed step.

export type PlannedChange =
  | { op: "upsert"; objectType: string; id: string; before: OntologyObject | null; after: OntologyObject }
  | { op: "link"; linkType: string; source: string; target: string };

export interface ActionContext {
  store: OntologyStore;
  principal: Principal;
  params: Record<string, unknown>;
  now: Date;
}

export interface PlanResult {
  issues: string[];
  /** Object the action targets (checked against row-level policy). */
  subject?: OntologyObject;
  changes: PlannedChange[];
}

export interface ActionTypeDefinition {
  id: string;
  displayName: string;
  description: string;
  objectType: string;
  parameters: Record<string, PropertyDefinition>;
  /** Roles that may dry-run (plan) this action. */
  planRoles: readonly string[];
  /** Roles that may commit this action. Must be a subset of planRoles. */
  commitRoles: readonly string[];
  /** Human/agent-readable list of the pre-conditions the planner enforces. */
  preconditions: readonly string[];
  plan(ctx: ActionContext): PlanResult;
}

export interface ActionDescriptor extends Omit<ActionTypeDefinition, "plan"> {}

export interface ActionOutcome {
  status: "planned" | "applied" | "denied" | "invalid";
  action: string;
  dryRun: boolean;
  issues: string[];
  changes: PlannedChange[];
  planHash?: string;
  audit: AuditEntry;
}

const ACTION_ID = /^[a-z][a-z0-9_]{0,63}$/;

function paramsType(def: ActionTypeDefinition): ObjectTypeDefinition {
  // Re-use the object instance validator for typed parameters. The empty
  // primary key never matches a property, so only `required` flags apply.
  return {
    id: `${def.id}_params`,
    displayName: def.id,
    primaryKey: "",
    properties: def.parameters,
    schemaVersion: 1,
  };
}

export function planHashOf(action: string, params: Record<string, unknown>, changes: PlannedChange[]): string {
  // Hash covers the "before" state, so a commit against changed data fails.
  const stable = changes.map((c) => (c.op === "upsert" ? { ...c, after: { ...c.after, placed_at: undefined } } : c));
  return createHash("sha256").update(canonicalJson({ action, params, changes: stable })).digest("hex");
}

export class ActionRegistry {
  readonly store: OntologyStore;
  readonly policies: PolicyEngine;
  readonly audit: AuditLog;
  private actions = new Map<string, ActionTypeDefinition>();
  private now: () => Date;

  constructor(store: OntologyStore, policies: PolicyEngine, opts: { audit?: AuditLog; now?: () => Date } = {}) {
    this.store = store;
    this.policies = policies;
    this.audit = opts.audit ?? new AuditLog();
    this.now = opts.now ?? (() => new Date());
  }

  register(def: ActionTypeDefinition): ActionDescriptor {
    const issues: string[] = [];
    if (!ACTION_ID.test(def?.id ?? "")) issues.push(`action id "${def?.id}" must be snake_case`);
    if (this.actions.has(def.id)) issues.push(`action "${def.id}" already exists`);
    if (!this.store.registry.getObjectType(def.objectType)) issues.push(`unknown object type "${def.objectType}"`);
    if (!def.planRoles?.length) issues.push("planRoles must be non-empty");
    for (const r of def.commitRoles ?? []) {
      if (!def.planRoles?.includes(r)) issues.push(`commit role "${r}" must also be a plan role`);
    }
    if (typeof def.plan !== "function") issues.push("plan must be a function");
    for (const [name, p] of Object.entries(def.parameters ?? {})) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) issues.push(`parameter "${name}" must be snake_case`);
      if (!["string", "number", "integer", "boolean", "datetime", "json"].includes(p.type)) {
        issues.push(`parameter "${name}" has unknown type "${p.type}"`);
      }
    }
    if (issues.length) throw new OntologyValidationError("Invalid action type", issues);
    this.actions.set(def.id, def);
    return this.describe(def.id)!;
  }

  describe(id: string): ActionDescriptor | undefined {
    const a = this.actions.get(id);
    if (!a) return undefined;
    const { plan: _plan, ...rest } = a;
    return structuredClone(rest);
  }

  list(): ActionDescriptor[] {
    return [...this.actions.keys()].sort().map((id) => this.describe(id)!);
  }

  /**
   * Runs an action. `dryRun` defaults to true. A commit (dryRun: false) must
   * pass `confirmPlanHash` from an earlier dry run of the same params.
   */
  execute(
    principal: Principal,
    actionId: string,
    params: Record<string, unknown>,
    opts: { dryRun?: boolean; confirmPlanHash?: string } = {},
  ): ActionOutcome {
    const dryRun = opts.dryRun !== false;
    const at = this.now();
    const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    const finish = (
      status: ActionOutcome["status"],
      issues: string[],
      changes: PlannedChange[] = [],
      planHash?: string,
    ): ActionOutcome => {
      const audit = this.audit.append({
        at: at.toISOString(),
        principal: principal?.id ?? "anonymous",
        action: actionId,
        outcome: status,
        dryRun,
        params: safeParams,
        ...(issues.length ? { detail: issues.join("; ") } : {}),
        ...(planHash ? { planHash } : {}),
      });
      return { status, action: actionId, dryRun, issues, changes, ...(planHash ? { planHash } : {}), audit };
    };

    const def = this.actions.get(actionId);
    if (!def) return finish("invalid", [`unknown action "${actionId}"`]);
    const roles = principal?.roles ?? [];
    const allowed = dryRun ? def.planRoles : def.commitRoles;
    if (!roles.some((r) => allowed.includes(r))) {
      return finish("denied", [`${principal?.id ?? "anonymous"} may not ${dryRun ? "plan" : "commit"} ${actionId}`]);
    }
    const paramIssues = validateObjectInstance(paramsType(def), safeParams);
    if (paramIssues.length) return finish("invalid", paramIssues);

    const plan = def.plan({ store: this.store, principal, params: structuredClone(safeParams), now: at });
    if (plan.subject) {
      const row = this.policies.canReadRow(principal, def.objectType, plan.subject);
      if (!row.allowed) return finish("denied", [row.reason]);
    }
    if (plan.issues.length) return finish("invalid", plan.issues);
    const planHash = planHashOf(actionId, safeParams, plan.changes);
    if (dryRun) return finish("planned", [], plan.changes, planHash);

    if (!opts.confirmPlanHash) return finish("invalid", ["commit requires confirmPlanHash from a dry run"], plan.changes);
    if (opts.confirmPlanHash !== planHash) {
      return finish("invalid", ["plan is stale: state or params changed since the dry run"], plan.changes);
    }
    const applyIssues = this.apply(plan.changes);
    if (applyIssues.length) return finish("invalid", applyIssues, plan.changes, planHash);
    return finish("applied", [], plan.changes, planHash);
  }

  /** Applies changes all-or-nothing, rolling back upserts on failure. */
  private apply(changes: PlannedChange[]): string[] {
    const undo: Array<() => void> = [];
    try {
      for (const c of changes) {
        if (c.op === "upsert") {
          this.store.upsert(c.objectType, c.after);
          undo.push(() => {
            if (c.before) this.store.upsert(c.objectType, c.before);
            else this.store.delete(c.objectType, c.id);
          });
        } else {
          this.store.link(c.linkType, c.source, c.target);
          undo.push(() => this.store.unlink(c.linkType, c.source, c.target));
        }
      }
      return [];
    } catch (err) {
      for (const u of undo.reverse()) u();
      return [err instanceof OntologyValidationError ? err.message : String(err)];
    }
  }
}

function ownedWallets(store: OntologyStore, accountId: string): OntologyObject[] {
  return store
    .listLinks("owns")
    .filter((l) => l.source === accountId)
    .map((l) => store.get("Wallet", l.target))
    .filter((w): w is OntologyObject => !!w);
}

/** Currency used to collateralise buy orders. */
export const SETTLEMENT_ASSET = "USD";

export const PLACE_ORDER: ActionTypeDefinition = {
  id: "place_order",
  displayName: "Place order",
  description: "Declares a new limit or market order for an account. Ontology record only; no funds move.",
  objectType: "Order",
  parameters: {
    order_id: { type: "string", required: true, description: "Client-chosen idempotency id." },
    account_id: { type: "string", required: true },
    asset_symbol: { type: "string", required: true },
    side: { type: "string", enum: ["buy", "sell"], required: true },
    order_type: { type: "string", enum: ["limit", "market"], required: true },
    quantity: { type: "number", required: true },
    limit_price_cents: { type: "integer" },
  },
  planRoles: ["trader", "ops", "agent"],
  commitRoles: ["trader", "ops"],
  preconditions: [
    "order_id is unused",
    "account exists and is active",
    "asset exists, is listed and is not the settlement currency",
    "quantity > 0",
    "limit orders need a positive limit_price_cents on the asset's tick; market orders must not set one",
    `buy limit orders need available ${SETTLEMENT_ASSET} (balance - held) >= quantity x limit price`,
    "sell orders need an owned wallet in the asset",
  ],
  plan({ store, params, now }) {
    const p = params as {
      order_id: string;
      account_id: string;
      asset_symbol: string;
      side: "buy" | "sell";
      order_type: "limit" | "market";
      quantity: number;
      limit_price_cents?: number;
    };
    const issues: string[] = [];
    if (store.get("Order", p.order_id)) issues.push(`order "${p.order_id}" already exists`);
    const account = store.get("Account", p.account_id);
    if (!account) issues.push(`account "${p.account_id}" not found`);
    else if (account.status !== "active") issues.push(`account "${p.account_id}" is ${account.status}`);
    const asset = store.get("Asset", p.asset_symbol);
    if (!asset) issues.push(`asset "${p.asset_symbol}" not found`);
    else {
      if (!asset.listed) issues.push(`asset "${p.asset_symbol}" is not listed`);
      if (asset.asset_class === "currency") issues.push(`"${p.asset_symbol}" is a settlement currency, not tradable`);
    }
    if (!(p.quantity > 0)) issues.push("quantity must be > 0");
    if (p.order_type === "limit") {
      if (p.limit_price_cents === undefined || p.limit_price_cents <= 0) {
        issues.push("limit orders need a positive limit_price_cents");
      } else if (asset && p.limit_price_cents % (asset.tick_size_cents as number) !== 0) {
        issues.push(`limit_price_cents must be a multiple of tick ${asset.tick_size_cents}`);
      }
    } else if (p.limit_price_cents !== undefined) {
      issues.push("market orders must not set limit_price_cents");
    }
    if (account) {
      const wallets = ownedWallets(store, p.account_id);
      if (p.side === "buy" && p.order_type === "limit" && p.limit_price_cents && p.limit_price_cents > 0) {
        const cash = wallets.find((w) => w.asset_symbol === SETTLEMENT_ASSET);
        const need = Math.ceil(p.quantity * p.limit_price_cents);
        const avail = cash ? (cash.balance_cents as number) - (cash.held_cents as number) : 0;
        if (avail < need) issues.push(`insufficient ${SETTLEMENT_ASSET}: need ${need} cents, available ${avail}`);
      }
      if (p.side === "sell" && !wallets.some((w) => w.asset_symbol === p.asset_symbol)) {
        issues.push(`account "${p.account_id}" holds no ${p.asset_symbol} wallet`);
      }
    }
    const order: OntologyObject = {
      order_id: p.order_id,
      account_id: p.account_id,
      asset_symbol: p.asset_symbol,
      side: p.side,
      order_type: p.order_type,
      quantity: p.quantity,
      filled_quantity: 0,
      ...(p.limit_price_cents !== undefined ? { limit_price_cents: p.limit_price_cents } : {}),
      status: "open",
      placed_at: now.toISOString(),
    };
    return {
      issues,
      subject: order,
      changes: issues.length
        ? []
        : [
            { op: "upsert", objectType: "Order", id: p.order_id, before: null, after: order },
            { op: "link", linkType: "placed_by", source: p.order_id, target: p.account_id },
          ],
    };
  },
};

export const CANCEL_ORDER: ActionTypeDefinition = {
  id: "cancel_order",
  displayName: "Cancel order",
  description: "Marks a working order cancelled. Ontology record only; no funds move.",
  objectType: "Order",
  parameters: {
    order_id: { type: "string", required: true },
  },
  planRoles: ["trader", "ops", "agent"],
  commitRoles: ["trader", "ops"],
  preconditions: ["order exists", `order status is one of ${OPEN_ORDER_STATUSES.join(", ")}`],
  plan({ store, params }) {
    const id = params.order_id as string;
    const order = store.get("Order", id);
    if (!order) return { issues: [`order "${id}" not found`], changes: [] };
    if (!(OPEN_ORDER_STATUSES as readonly unknown[]).includes(order.status)) {
      return { issues: [`order "${id}" is ${order.status}`], subject: order, changes: [] };
    }
    return {
      issues: [],
      subject: order,
      changes: [{ op: "upsert", objectType: "Order", id, before: order, after: { ...order, status: "cancelled" } }],
    };
  },
};

export function registerExchangeActions(actions: ActionRegistry): ActionRegistry {
  actions.register(PLACE_ORDER);
  actions.register(CANCEL_ORDER);
  return actions;
}
