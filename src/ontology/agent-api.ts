import { ActionRegistry, registerExchangeActions, type ActionOutcome } from "./actions.ts";
import { AuditLog } from "./audit.ts";
import { seedExchangeLineage, type LineageGraph, type LineageNodeKind } from "./lineage.ts";
import { OntologyFileStore, type OntologyState } from "./persistence.ts";
import { EXCHANGE_POLICIES, PolicyEngine, type PolicySet, type Principal } from "./policy.ts";
import { OntologyQueryEngine, QueryDeniedError, type Direction, type ObjectRef } from "./query.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyStore } from "./store.ts";
import { OntologyValidationError, type Predicate } from "./types.ts";

// Agent surface for the ontology: MCP-style tool descriptors, a transport-
// agnostic tool dispatcher, and a Web-standard (Request -> Response) HTTP
// handler that serves both plain REST tool calls and MCP JSON-RPC 2.0
// (initialize / tools/list / tools/call). The caller's Principal always comes
// from the server-side `authenticate` hook, never from the request body, and
// every read/write goes through the same PolicyEngine, query engine and
// governed ActionRegistry used everywhere else, so agents get exactly the
// rows and columns their principal may see and actions stay dry-run-first.

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MAX_BODY_BYTES = 64 * 1024;

type JsonSchema = Record<string, unknown>;

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

const ref: JsonSchema = {
  type: "object",
  required: ["objectType", "id"],
  additionalProperties: false,
  properties: { objectType: { type: "string" }, id: { type: "string" } },
};
const predicates: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    required: ["property", "op", "value"],
    additionalProperties: false,
    properties: {
      property: { type: "string" },
      op: { enum: ["eq", "neq", "in", "gt", "gte", "lt", "lte", "contains"] },
      value: {},
    },
  },
};
const direction: JsonSchema = { enum: ["out", "in", "both"] };
const stringList: JsonSchema = { type: "array", items: { type: "string" } };

export const ONTOLOGY_TOOLS: readonly ToolDescriptor[] = Object.freeze([
  {
    name: "ontology_describe",
    description:
      "Lists the governed ontology: object types (typed properties, primary key, schema version), link types (direction, cardinality), metric definitions (one canonical computation each) and action types. Call this first to learn where data lives and how KPIs are computed.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_search",
    description: "Filtered, ordered, paginated search over objects of one type that the caller may read. Sensitive columns are masked.",
    inputSchema: {
      type: "object",
      required: ["objectType"],
      additionalProperties: false,
      properties: {
        objectType: { type: "string" },
        filter: predicates,
        orderBy: {
          type: "object",
          required: ["property"],
          additionalProperties: false,
          properties: { property: { type: "string" }, direction: { enum: ["asc", "desc"] } },
        },
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_get",
    description: "Fetches one object by type and primary key. A missing object and one outside the caller's scope give the same error.",
    inputSchema: ref,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_neighbours",
    description: "Objects directly linked to an object, optionally limited to some link types and a direction.",
    inputSchema: {
      type: "object",
      required: ["from"],
      additionalProperties: false,
      properties: { from: ref, linkTypes: stringList, direction, limit: { type: "integer", minimum: 1 } },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_paths",
    description: "Shortest-first multi-hop link paths between two objects, with a depth limit. Never routes through rows the caller cannot read.",
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      additionalProperties: false,
      properties: {
        from: ref,
        to: ref,
        linkTypes: stringList,
        direction,
        maxDepth: { type: "integer", minimum: 1 },
        maxPaths: { type: "integer", minimum: 1 },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_aggregate",
    description: "Computes a governed metric (e.g. volume, realised_pnl, open_order_count), optionally grouped, over the rows the caller may read.",
    inputSchema: {
      type: "object",
      required: ["metric"],
      additionalProperties: false,
      properties: { metric: { type: "string" }, groupBy: stringList, filter: predicates },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_lineage",
    description:
      "Lineage and impact analysis for a lineage node id such as 'object:Order', 'field:Order.status' or 'metric:volume'. direction=downstream lists everything that depends on it; upstream lists where it comes from.",
    inputSchema: {
      type: "object",
      required: ["node"],
      additionalProperties: false,
      properties: {
        node: { type: "string" },
        direction: { enum: ["downstream", "upstream"] },
        maxDepth: { type: "integer", minimum: 1 },
        kinds: stringList,
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "ontology_action",
    description:
      "Runs a governed action (place_order, cancel_order). Dry-run by default: returns the planned changes and a planHash. To commit, call again with dryRun=false and confirmPlanHash set to that planHash. Only ontology records change; no funds move.",
    inputSchema: {
      type: "object",
      required: ["action", "params"],
      additionalProperties: false,
      properties: {
        action: { type: "string" },
        params: { type: "object" },
        dryRun: { type: "boolean" },
        confirmPlanHash: { type: "string" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
]);

const TOOL_NAMES = new Set(ONTOLOGY_TOOLS.map((t) => t.name));

export class ToolError extends Error {
  readonly code: "bad_request" | "forbidden" | "not_found";
  readonly issues: string[];
  constructor(code: ToolError["code"], message: string, issues: string[] = []) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.issues = issues;
  }
}

// ---- argument helpers: shape checks only; engines do the semantic validation.

type Args = Record<string, unknown>;

function isObj(v: unknown): v is Args {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function checkKeys(args: Args, allowed: readonly string[], required: readonly string[]): void {
  const issues: string[] = [];
  for (const k of Object.keys(args)) if (!allowed.includes(k)) issues.push(`unexpected argument "${k}"`);
  for (const k of required) if (args[k] === undefined) issues.push(`missing argument "${k}"`);
  if (issues.length) throw new ToolError("bad_request", "Invalid arguments", issues);
}

function str(args: Args, k: string): string {
  const v = args[k];
  if (typeof v !== "string" || !v) throw new ToolError("bad_request", "Invalid arguments", [`${k} must be a non-empty string`]);
  return v;
}

function optStr(args: Args, k: string): string | undefined {
  return args[k] === undefined ? undefined : str(args, k);
}

function optInt(args: Args, k: string): number | undefined {
  const v = args[k];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new ToolError("bad_request", "Invalid arguments", [`${k} must be an integer`]);
  }
  return v;
}

function optStrings(args: Args, k: string): string[] | undefined {
  const v = args[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) {
    throw new ToolError("bad_request", "Invalid arguments", [`${k} must be an array of strings`]);
  }
  return v as string[];
}

function optEnum<T extends string>(args: Args, k: string, values: readonly T[]): T | undefined {
  const v = args[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !values.includes(v as T)) {
    throw new ToolError("bad_request", "Invalid arguments", [`${k} must be one of ${values.join(", ")}`]);
  }
  return v as T;
}

function objRef(args: Args, k: string): ObjectRef {
  const v = args[k];
  if (!isObj(v)) throw new ToolError("bad_request", "Invalid arguments", [`${k} must be an object reference`]);
  checkKeys(v, ["objectType", "id"], ["objectType", "id"]);
  return { objectType: str(v, "objectType"), id: str(v, "id") };
}

function optPredicates(args: Args, k: string): Predicate[] | undefined {
  const v = args[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((p) => !isObj(p))) {
    throw new ToolError("bad_request", "Invalid arguments", [`${k} must be an array of predicates`]);
  }
  return v as Predicate[];
}

const DIRECTIONS: readonly Direction[] = ["out", "in", "both"];
const LINEAGE_KINDS: readonly LineageNodeKind[] = [
  "source",
  "transformation",
  "object_type",
  "field",
  "link_type",
  "metric",
  "consumer",
];

export interface OntologyServiceState extends OntologyState {
  policies: PolicyEngine;
  audit: AuditLog;
}

export interface OntologyServiceOptions {
  now?: () => Date;
  /** Called after every committed action so state can be persisted. */
  onCommit?: (state: OntologyServiceState) => Promise<void> | void;
  /** Called after an action that was not committed (dry run, denial, invalid) so its audit entry can be persisted. */
  onAudit?: (state: OntologyServiceState) => Promise<void> | void;
}

/** One ontology instance plus the policy-checked query and action surfaces. */
export class OntologyService {
  readonly registry: OntologyRegistry;
  readonly store: OntologyStore;
  readonly lineage: LineageGraph;
  readonly policies: PolicyEngine;
  readonly query: OntologyQueryEngine;
  readonly actions: ActionRegistry;
  private onCommit?: OntologyServiceOptions["onCommit"];
  private onAudit?: OntologyServiceOptions["onAudit"];

  constructor(
    state: OntologyState,
    policySet: PolicySet = state.policySet ?? EXCHANGE_POLICIES,
    opts: OntologyServiceOptions & { audit?: AuditLog } = {},
  ) {
    this.registry = state.registry;
    this.store = state.store;
    this.lineage = state.lineage;
    this.policies = new PolicyEngine(state.registry, policySet);
    this.query = new OntologyQueryEngine(state.store, this.policies);
    this.actions = registerExchangeActions(
      new ActionRegistry(state.store, this.policies, { audit: opts.audit ?? state.audit, now: opts.now }),
    );
    this.onCommit = opts.onCommit;
    this.onAudit = opts.onAudit;
  }

  /** Fresh exchange ontology: seeded schema and lineage, empty object store. */
  static seeded(opts: OntologyServiceOptions = {}): OntologyService {
    return new OntologyService(seededState(opts.now), EXCHANGE_POLICIES, opts);
  }

  get state(): OntologyServiceState {
    return {
      registry: this.registry,
      store: this.store,
      lineage: this.lineage,
      policySet: this.policies.snapshot(),
      policies: this.policies,
      audit: this.actions.audit,
    };
  }

  listTools(): ToolDescriptor[] {
    return structuredClone([...ONTOLOGY_TOOLS]);
  }

  describe(principal: Principal) {
    const objectTypes = this.registry.listObjectTypes({ includeDeprecated: true }).map((t) => ({
      ...t,
      readable: this.policies.canAccessType(principal, t.id).allowed,
      maskedColumns: Object.keys(t.properties).filter((c) => this.policies.isMasked(principal, t.id, c)),
    }));
    return {
      objectTypes,
      linkTypes: this.registry.listLinkTypes(),
      metrics: this.registry.listMetrics(),
      actions: this.actions.list().map((a) => ({
        ...a,
        canPlan: a.planRoles.some((r) => principal.roles.includes(r)),
        canCommit: a.commitRoles.some((r) => principal.roles.includes(r)),
      })),
    };
  }

  /** Dispatches one tool call. Throws ToolError / QueryDeniedError / OntologyValidationError. */
  async callTool(principal: Principal, name: string, rawArgs: unknown): Promise<unknown> {
    if (!TOOL_NAMES.has(name)) throw new ToolError("not_found", `Unknown tool "${name}"`);
    const args: Args = rawArgs === undefined || rawArgs === null ? {} : (rawArgs as Args);
    if (!isObj(args)) throw new ToolError("bad_request", "Arguments must be a JSON object");

    switch (name) {
      case "ontology_describe":
        checkKeys(args, [], []);
        return this.describe(principal);
      case "ontology_search":
        checkKeys(args, ["objectType", "filter", "orderBy", "limit", "offset"], ["objectType"]);
        if (args.orderBy !== undefined) {
          if (!isObj(args.orderBy)) throw new ToolError("bad_request", "Invalid arguments", ["orderBy must be an object"]);
          checkKeys(args.orderBy, ["property", "direction"], ["property"]);
        }
        return this.query.search(principal, {
          objectType: str(args, "objectType"),
          filter: optPredicates(args, "filter"),
          orderBy: isObj(args.orderBy)
            ? { property: str(args.orderBy, "property"), direction: optEnum(args.orderBy, "direction", ["asc", "desc"]) }
            : undefined,
          limit: optInt(args, "limit"),
          offset: optInt(args, "offset"),
        });
      case "ontology_get":
        checkKeys(args, ["objectType", "id"], ["objectType", "id"]);
        return this.query.get(principal, { objectType: str(args, "objectType"), id: str(args, "id") });
      case "ontology_neighbours":
        checkKeys(args, ["from", "linkTypes", "direction", "limit"], ["from"]);
        return {
          neighbours: this.query.neighbours(principal, {
            from: objRef(args, "from"),
            linkTypes: optStrings(args, "linkTypes"),
            direction: optEnum(args, "direction", DIRECTIONS),
            limit: optInt(args, "limit"),
          }),
        };
      case "ontology_paths":
        checkKeys(args, ["from", "to", "linkTypes", "direction", "maxDepth", "maxPaths"], ["from", "to"]);
        return this.query.paths(principal, {
          from: objRef(args, "from"),
          to: objRef(args, "to"),
          linkTypes: optStrings(args, "linkTypes"),
          direction: optEnum(args, "direction", DIRECTIONS),
          maxDepth: optInt(args, "maxDepth"),
          maxPaths: optInt(args, "maxPaths"),
        });
      case "ontology_aggregate":
        checkKeys(args, ["metric", "groupBy", "filter"], ["metric"]);
        return this.query.aggregate(principal, {
          metric: str(args, "metric"),
          groupBy: optStrings(args, "groupBy"),
          filter: optPredicates(args, "filter"),
        });
      case "ontology_lineage":
        return this.lineageTool(args);
      case "ontology_action":
        return this.actionTool(principal, args);
    }
    throw new ToolError("not_found", `Unknown tool "${name}"`);
  }

  private lineageTool(args: Args) {
    // Lineage is schema-level metadata (no row values), so any authenticated
    // principal may read it.
    checkKeys(args, ["node", "direction", "maxDepth", "kinds"], ["node"]);
    const node = str(args, "node");
    if (!this.lineage.getNode(node)) throw new ToolError("not_found", `Unknown lineage node "${node}"`);
    const dir = optEnum(args, "direction", ["downstream", "upstream"] as const) ?? "downstream";
    const kinds = optStrings(args, "kinds");
    const bad = (kinds ?? []).filter((k) => !LINEAGE_KINDS.includes(k as LineageNodeKind));
    if (bad.length) throw new ToolError("bad_request", "Invalid arguments", bad.map((k) => `unknown lineage kind "${k}"`));
    const opts = { maxDepth: optInt(args, "maxDepth"), kinds: kinds as LineageNodeKind[] | undefined };
    const entries = dir === "downstream" ? this.lineage.impactOf(node, opts) : this.lineage.upstreamOf(node, opts);
    return {
      node,
      direction: dir,
      entries,
      ...(dir === "downstream" ? { affectedConsumers: this.lineage.affectedConsumers(node) } : {}),
    };
  }

  private async actionTool(principal: Principal, args: Args): Promise<ActionOutcome> {
    checkKeys(args, ["action", "params", "dryRun", "confirmPlanHash"], ["action", "params"]);
    if (!isObj(args.params)) throw new ToolError("bad_request", "Invalid arguments", ["params must be an object"]);
    if (args.dryRun !== undefined && typeof args.dryRun !== "boolean") {
      throw new ToolError("bad_request", "Invalid arguments", ["dryRun must be a boolean"]);
    }
    const outcome = this.actions.execute(principal, str(args, "action"), args.params, {
      dryRun: args.dryRun as boolean | undefined,
      confirmPlanHash: optStr(args, "confirmPlanHash"),
    });
    if (outcome.status === "applied" && this.onCommit) await this.onCommit(this.state);
    else if (this.onAudit) await this.onAudit(this.state);
    return outcome;
  }
}

export function seededState(now?: () => Date): OntologyState {
  const registry = seedExchangeOntology(new OntologyRegistry({ now }));
  return {
    registry,
    store: new OntologyStore(registry, { now }),
    lineage: seedExchangeLineage(registry, { now }),
    policySet: structuredClone(EXCHANGE_POLICIES),
    audit: new AuditLog(),
  };
}

/** Loads (or seeds) the ontology from disk and persists after every committed action. */
export async function openFileBackedService(
  file: OntologyFileStore = new OntologyFileStore(OntologyFileStore.defaultPath()),
  opts: { now?: () => Date } = {},
): Promise<OntologyService> {
  const state = await file.loadOrInit(() => seededState(opts.now));
  return new OntologyService(state, state.policySet ?? EXCHANGE_POLICIES, {
    now: opts.now,
    onCommit: async (s) => {
      await file.save(s);
    },
    onAudit: async (s) => {
      await file.save(s);
    },
  });
}

// ---- error mapping

interface ErrorBody {
  error: string;
  message: string;
  issues?: string[];
}

function classify(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof ToolError) {
    const status = err.code === "not_found" ? 404 : err.code === "forbidden" ? 403 : 400;
    return { status, body: { error: err.code, message: err.message, ...(err.issues.length ? { issues: err.issues } : {}) } };
  }
  if (err instanceof QueryDeniedError) return { status: 403, body: { error: "forbidden", message: err.message } };
  if (err instanceof OntologyValidationError) {
    return { status: 400, body: { error: "bad_request", message: err.message, issues: err.issues } };
  }
  // Never echo internal error details to callers.
  return { status: 500, body: { error: "internal", message: "Internal error" } };
}

function actionStatus(outcome: ActionOutcome): number {
  if (outcome.status === "denied") return 403;
  if (outcome.status === "invalid") return 422;
  return 200;
}

// ---- HTTP + MCP transport

export interface OntologyHttpOptions {
  /** Resolves the caller from server-side session state; null = unauthenticated. */
  authenticate: (request: Request) => Promise<Principal | null> | Principal | null;
  /** Path prefix the handler is mounted at. Default "/api/ontology". */
  basePath?: string;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

async function readJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  // Requiring application/json forces a CORS preflight for cross-site callers,
  // so a plain HTML form on another origin cannot drive this endpoint.
  if (!/^application\/json\b/i.test(type)) {
    return { ok: false, response: json(415, { error: "unsupported_media_type", message: "Content-Type must be application/json" }) };
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return { ok: false, response: json(413, { error: "payload_too_large", message: `Body exceeds ${MAX_BODY_BYTES} bytes` }) };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return { ok: false, response: json(413, { error: "payload_too_large", message: `Body exceeds ${MAX_BODY_BYTES} bytes` }) };
  }
  if (buf.byteLength === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { ok: false, response: json(400, { error: "bad_request", message: "Body is not valid JSON" }) };
  }
}

type JsonRpcId = string | number | null;

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

async function handleRpc(service: OntologyService, principal: Principal, msg: unknown): Promise<object | null> {
  if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(null, -32600, "Invalid Request");
  }
  const isNotification = !("id" in msg);
  const id = (typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null) as JsonRpcId;
  if (isNotification) return null;
  const params = isObj(msg.params) ? msg.params : {};
  switch (msg.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "cumulus-exchange-ontology", version: "1.0.0" },
        instructions:
          "Call ontology_describe first. Metrics have one canonical definition; use ontology_aggregate rather than computing KPIs yourself. Actions are dry-run first.",
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: service.listTools() });
    case "tools/call": {
      if (typeof params.name !== "string") return rpcError(id, -32602, "Invalid params: name is required");
      if (!TOOL_NAMES.has(params.name)) return rpcError(id, -32602, `Unknown tool "${params.name}"`);
      try {
        const result = await service.callTool(principal, params.name, params.arguments);
        const failed =
          params.name === "ontology_action" && isObj(result) && (result.status === "denied" || result.status === "invalid");
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: failed,
        });
      } catch (err) {
        const { status, body } = classify(err);
        if (status === 500) return rpcError(id, -32603, "Internal error");
        // Tool-level failures are reported in the result so the agent can self-correct.
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

/**
 * Routes (relative to basePath, default /api/ontology):
 *   GET  /            -> ontology_describe for the caller
 *   GET  /tools       -> MCP tool descriptors
 *   POST /tools/:name -> call a tool; body = tool arguments
 *   POST /mcp         -> MCP JSON-RPC 2.0 (single message or batch)
 */
export function createOntologyHttpHandler(service: OntologyService, opts: OntologyHttpOptions) {
  const base = (opts.basePath ?? "/api/ontology").replace(/\/+$/, "");

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      return json(404, { error: "not_found", message: "Not found" });
    }
    const rest = url.pathname.slice(base.length).replace(/\/+$/, "") || "/";

    let principal: Principal | null;
    try {
      principal = await opts.authenticate(request);
    } catch {
      principal = null;
    }
    if (!principal) {
      return json(401, { error: "unauthorized", message: "Sign in required" }, { "www-authenticate": "Bearer" });
    }

    try {
      if (rest === "/") {
        if (request.method !== "GET") return json(405, { error: "method_not_allowed", message: "Use GET" }, { allow: "GET" });
        return json(200, service.describe(principal));
      }
      if (rest === "/tools") {
        if (request.method !== "GET") return json(405, { error: "method_not_allowed", message: "Use GET" }, { allow: "GET" });
        return json(200, { tools: service.listTools() });
      }
      const toolMatch = /^\/tools\/([a-z_]{1,64})$/.exec(rest);
      if (toolMatch) {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed", message: "Use POST" }, { allow: "POST" });
        const body = await readJsonBody(request);
        if (!body.ok) return body.response;
        const result = await service.callTool(principal, toolMatch[1], body.value);
        const status = toolMatch[1] === "ontology_action" ? actionStatus(result as ActionOutcome) : 200;
        return json(status, { result });
      }
      if (rest === "/mcp") {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed", message: "Use POST" }, { allow: "POST" });
        const body = await readJsonBody(request);
        if (!body.ok) return body.response;
        if (Array.isArray(body.value)) {
          if (body.value.length === 0 || body.value.length > 20) {
            return json(400, rpcError(null, -32600, "Batch must contain 1-20 messages"));
          }
          const out: object[] = [];
          for (const m of body.value) {
            const r = await handleRpc(service, principal, m);
            if (r) out.push(r);
          }
          return out.length ? json(200, out) : new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
        }
        const r = await handleRpc(service, principal, body.value);
        return r ? json(200, r) : new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
      }
      return json(404, { error: "not_found", message: "Not found" });
    } catch (err) {
      const { status, body } = classify(err);
      return json(status, body);
    }
  };
}
