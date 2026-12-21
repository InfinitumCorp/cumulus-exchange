import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  MAX_BODY_BYTES,
  MCP_PROTOCOL_VERSION,
  ONTOLOGY_TOOLS,
  OntologyService,
  ToolError,
  createOntologyHttpHandler,
  openFileBackedService,
} from "./agent-api.ts";
import { AuditLog } from "./audit.ts";
import { OntologyFileStore } from "./persistence.ts";
import { EXCHANGE_POLICIES, MASK, type Principal } from "./policy.ts";
import { QueryDeniedError } from "./query.ts";

const clock = () => new Date("2026-12-20T15:40:00.000Z");
const alice: Principal = { id: "alice", roles: ["trader"], attributes: { account_id: "a1" } };
const ops: Principal = { id: "ops-1", roles: ["ops"] };
const agent: Principal = { id: "agent-1", roles: ["agent"] };

const PRINCIPALS: Record<string, Principal> = { alice, ops, agent };

function populate(service: OntologyService) {
  const { store } = service;
  for (const id of ["a1", "a2"]) {
    store.upsert("Account", {
      account_id: id,
      display_name: `Acct ${id}`,
      email: `${id}@example.test`,
      tier: "retail",
      status: "active",
      created_at: "2026-12-01T00:00:00Z",
    });
  }
  store.upsert("Asset", { symbol: "USD", name: "US dollar", asset_class: "currency", tick_size_cents: 1, listed: true });
  store.upsert("Asset", { symbol: "GPU1H", name: "GPU hour", asset_class: "compute", tick_size_cents: 5, listed: true });
  store.upsert("Wallet", { wallet_id: "w1", asset_symbol: "USD", balance_cents: 100_000, held_cents: 0 });
  store.link("owns", "a1", "w1");
  for (const [id, acct, status] of [["o1", "a1", "open"], ["o2", "a2", "open"], ["o3", "a2", "cancelled"]] as const) {
    store.upsert("Order", {
      order_id: id,
      account_id: acct,
      asset_symbol: "GPU1H",
      side: "buy",
      order_type: "limit",
      quantity: 1,
      filled_quantity: 0,
      limit_price_cents: 5000,
      status,
      placed_at: "2026-12-20T10:00:00Z",
    });
    store.link("placed_by", id, acct);
  }
  return service;
}

function world(opts: { onCommit?: () => void } = {}) {
  const service = populate(OntologyService.seeded({ now: clock, onCommit: opts.onCommit }));
  // Test auth: the principal comes from a server-side lookup keyed by a header,
  // standing in for the session lookup the real route performs.
  const handle = createOntologyHttpHandler(service, {
    authenticate: (req) => PRINCIPALS[req.headers.get("x-test-user") ?? ""] ?? null,
  });
  return { service, handle };
}

const BASE = "http://localhost/api/ontology";

function post(path: string, body: unknown, user = "alice", headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": user, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function get(path: string, user = "alice") {
  return new Request(`${BASE}${path}`, { headers: { "x-test-user": user } });
}

const buy = {
  order_id: "o9",
  account_id: "a1",
  asset_symbol: "GPU1H",
  side: "buy",
  order_type: "limit",
  quantity: 2,
  limit_price_cents: 5000,
};

describe("ontology agent tools", () => {
  it("publishes MCP tool descriptors with JSON schemas and unique names", () => {
    const names = ONTOLOGY_TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    for (const t of ONTOLOGY_TOOLS) {
      assert.match(t.name, /^ontology_[a-z_]+$/);
      assert.equal(t.inputSchema.type, "object");
      assert.ok(t.description.length > 20);
    }
    assert.ok(Object.isFrozen(ONTOLOGY_TOOLS));
    const { service } = world();
    const listed = service.listTools();
    listed[0].name = "tampered";
    assert.equal(service.listTools()[0].name, "ontology_describe");
  });

  it("describe reports per-principal readability, masking and action rights", async () => {
    const { service } = world();
    const forAlice = (await service.callTool(alice, "ontology_describe", {})) as ReturnType<OntologyService["describe"]>;
    const ledger = forAlice.objectTypes.find((t) => t.id === "LedgerEntry")!;
    assert.equal(ledger.readable, false);
    const place = forAlice.actions.find((a) => a.id === "place_order")!;
    assert.deepEqual([place.canPlan, place.canCommit], [true, true]);
    const forAgent = service.describe(agent);
    assert.ok(forAgent.objectTypes.find((t) => t.id === "Account")!.maskedColumns.includes("email"));
    assert.equal(forAgent.actions.find((a) => a.id === "place_order")!.canCommit, false);
    assert.deepEqual(
      forAgent.metrics.map((m) => m.id).sort(),
      ["open_order_count", "realised_pnl", "volume"],
    );
  });

  it("search, get and aggregate respect row scope", async () => {
    const { service } = world();
    const res = (await service.callTool(alice, "ontology_search", { objectType: "Order" })) as { total: number };
    assert.equal(res.total, 1);
    await assert.rejects(service.callTool(alice, "ontology_get", { objectType: "Order", id: "o2" }), QueryDeniedError);
    const agg = (await service.callTool(ops, "ontology_aggregate", {
      metric: "open_order_count",
      groupBy: ["account_id"],
    })) as { rows: Array<{ group: Record<string, unknown>; value: number }> };
    assert.equal(agg.rows.length, 2);
    const mine = (await service.callTool(alice, "ontology_aggregate", { metric: "open_order_count" })) as {
      rows: Array<{ value: number }>;
    };
    assert.equal(mine.rows[0].value, 1);
  });

  it("traverses links through the tool surface", async () => {
    const { service } = world();
    const n = (await service.callTool(ops, "ontology_neighbours", {
      from: { objectType: "Account", id: "a1" },
      direction: "both",
    })) as { neighbours: Array<{ linkType: string; ref: { id: string } }> };
    assert.deepEqual(n.neighbours.map((x) => `${x.linkType}:${x.ref.id}`).sort(), ["owns:w1", "placed_by:o1"]);
    const p = (await service.callTool(ops, "ontology_paths", {
      from: { objectType: "Order", id: "o1" },
      to: { objectType: "Wallet", id: "w1" },
      direction: "both",
      maxDepth: 3,
    })) as { paths: Array<{ steps: unknown[] }> };
    assert.equal(p.paths[0].steps.length, 2);
  });

  it("rejects unknown tools, unexpected arguments and badly typed arguments", async () => {
    const { service } = world();
    await assert.rejects(service.callTool(alice, "rm_rf", {}), (e: unknown) => e instanceof ToolError && e.code === "not_found");
    await assert.rejects(
      service.callTool(alice, "ontology_search", { objectType: "Order", principal: ops }),
      (e: unknown) => e instanceof ToolError && e.issues.includes('unexpected argument "principal"'),
    );
    await assert.rejects(service.callTool(alice, "ontology_search", { objectType: "Order", limit: "5" }), ToolError);
    await assert.rejects(service.callTool(alice, "ontology_neighbours", { from: "Account:a1" }), ToolError);
    await assert.rejects(service.callTool(alice, "ontology_search", []), ToolError);
  });

  it("lineage tool returns downstream impact and upstream provenance", async () => {
    const { service } = world();
    const down = (await service.callTool(agent, "ontology_lineage", { node: "field:Order.status" })) as {
      entries: Array<{ node: { id: string } }>;
      affectedConsumers: Array<{ id: string }>;
    };
    assert.ok(down.entries.some((e) => e.node.id === "metric:open_order_count"));
    assert.ok(down.affectedConsumers.some((c) => c.id === "consumer:ontology_agent"));
    const up = (await service.callTool(agent, "ontology_lineage", { node: "metric:realised_pnl", direction: "upstream" })) as {
      entries: Array<{ node: { id: string } }>;
    };
    assert.ok(up.entries.some((e) => e.node.id === "transform:compute_trade_pnl"));
    await assert.rejects(service.callTool(agent, "ontology_lineage", { node: "object:Nope" }), ToolError);
    await assert.rejects(service.callTool(agent, "ontology_lineage", { node: "object:Order", kinds: ["bogus"] }), ToolError);
  });
});

describe("ontology HTTP surface", () => {
  it("requires an authenticated principal", async () => {
    const { handle } = world();
    const res = await handle(get("/", "nobody"));
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
    const throwing = createOntologyHttpHandler(OntologyService.seeded(), {
      authenticate: () => {
        throw new Error("session store down");
      },
    });
    assert.equal((await throwing(get("/"))).status, 401);
  });

  it("serves describe and tool list with no-store JSON", async () => {
    const { handle } = world();
    const res = await handle(get("/"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(((await res.json()) as { objectTypes: unknown[] }).objectTypes.length >= 6);
    const tools = (await (await handle(get("/tools"))).json()) as { tools: Array<{ name: string }> };
    assert.equal(tools.tools.length, ONTOLOGY_TOOLS.length);
    assert.equal((await handle(post("/tools", {}))).status, 405);
    assert.equal((await handle(get("/nope"))).status, 404);
    assert.equal((await handle(new Request("http://localhost/api/other", { headers: { "x-test-user": "alice" } }))).status, 404);
  });

  it("maps validation, denial and transport errors to HTTP status codes", async () => {
    const { handle } = world();
    const masked = await handle(post("/tools/ontology_search", { objectType: "Account", filter: [{ property: "email", op: "eq", value: "a1@example.test" }] }, "agent"));
    assert.equal(masked.status, 403);
    assert.equal((await handle(post("/tools/ontology_search", { objectType: "Nope" }))).status, 400);
    assert.equal((await handle(post("/tools/ontology_unknown", {}))).status, 404);
    assert.equal((await handle(post("/tools/ontology_search", "{not json"))).status, 400);
    const form = new Request(`${BASE}/tools/ontology_describe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-test-user": "alice" },
      body: "a=1",
    });
    assert.equal((await handle(form)).status, 415);
    const big = await handle(post("/tools/ontology_search", { objectType: "Order", pad: "x".repeat(MAX_BODY_BYTES) }));
    assert.equal(big.status, 413);
  });

  it("serves lineage impact analysis over HTTP and MCP, rejecting bad nodes", async () => {
    const { handle } = world();
    const ok = await handle(post("/tools/ontology_lineage", { node: "field:Order.status" }, "agent"));
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { result: { entries: Array<{ node: { id: string } }> } };
    assert.ok(body.result.entries.some((e) => e.node.id === "metric:open_order_count"));
    const bad = await handle(post("/tools/ontology_lineage", { node: "object:Nope" }, "agent"));
    assert.ok(bad.status >= 400 && bad.status < 500);
    const rpc = await handle(
      post(
        "/mcp",
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ontology_lineage", arguments: { node: "metric:realised_pnl", direction: "upstream" } } },
        "agent",
      ),
    );
    assert.equal(rpc.status, 200);
    const out = (await rpc.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(out.result.isError, true);
    assert.match(out.result.content[0].text, /transform:compute_trade_pnl/);
    assert.equal((await handle(post("/tools/ontology_lineage", { node: "field:Order.status" }, "nobody"))).status, 401);
  });

  it("masks sensitive columns for agents over HTTP", async () => {
    const { handle } = world();
    const res = await handle(post("/tools/ontology_get", { objectType: "Account", id: "a1" }, "agent"));
    const body = (await res.json()) as { result: Record<string, unknown> };
    assert.equal(body.result.email, MASK);
  });

  it("runs place_order dry-run then commit with the plan hash, and audits both", async () => {
    let commits = 0;
    const { service, handle } = world({ onCommit: () => void commits++ });
    const dry = await handle(post("/tools/ontology_action", { action: "place_order", params: buy }));
    assert.equal(dry.status, 200);
    const planned = ((await dry.json()) as { result: { status: string; planHash: string } }).result;
    assert.equal(planned.status, "planned");
    assert.equal(service.store.get("Order", "o9"), undefined, "dry run must not write");
    assert.equal(commits, 0);

    const stale = await handle(post("/tools/ontology_action", { action: "place_order", params: buy, dryRun: false, confirmPlanHash: "0".repeat(64) }));
    assert.equal(stale.status, 422);

    const commit = await handle(
      post("/tools/ontology_action", { action: "place_order", params: buy, dryRun: false, confirmPlanHash: planned.planHash }),
    );
    assert.equal(commit.status, 200);
    assert.equal(((await commit.json()) as { result: { status: string } }).result.status, "applied");
    assert.equal(service.store.get("Order", "o9")?.status, "open");
    assert.equal(commits, 1);

    const outcomes = service.actions.audit.list().map((e) => e.outcome);
    assert.deepEqual(outcomes, ["planned", "invalid", "applied"]);
    assert.deepEqual(AuditLog.verify(service.actions.audit.list()), { ok: true });
  });

  it("lets agents plan but not commit, and blocks acting on another account's rows", async () => {
    const { handle } = world();
    const plan = await handle(post("/tools/ontology_action", { action: "place_order", params: buy }, "agent"));
    const { planHash } = ((await plan.json()) as { result: { planHash: string } }).result;
    const commit = await handle(
      post("/tools/ontology_action", { action: "place_order", params: buy, dryRun: false, confirmPlanHash: planHash }, "agent"),
    );
    assert.equal(commit.status, 403);
    const cancelOther = await handle(post("/tools/ontology_action", { action: "cancel_order", params: { order_id: "o2" } }));
    assert.equal(cancelOther.status, 403);
  });
});

describe("ontology MCP JSON-RPC", () => {
  // id null = notification (no id member, no response expected).
  const rpc = (method: string, params?: unknown, id: number | null = 1) => ({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

  it("initializes and lists tools", async () => {
    const { handle } = world();
    const init = (await (await handle(post("/mcp", rpc("initialize", { protocolVersion: MCP_PROTOCOL_VERSION })))).json()) as {
      result: { protocolVersion: string; capabilities: { tools: unknown } };
    };
    assert.equal(init.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.ok(init.result.capabilities.tools);
    const list = (await (await handle(post("/mcp", rpc("tools/list")))).json()) as { result: { tools: unknown[] } };
    assert.equal(list.result.tools.length, ONTOLOGY_TOOLS.length);
    const note = await handle(post("/mcp", rpc("notifications/initialized", undefined, null)));
    assert.equal(note.status, 202);
  });

  it("calls tools and reports tool failures as isError results", async () => {
    const { handle } = world();
    const ok = (await (
      await handle(post("/mcp", rpc("tools/call", { name: "ontology_aggregate", arguments: { metric: "open_order_count" } }), "ops"))
    ).json()) as { result: { isError: boolean; structuredContent: { rows: Array<{ value: number }> }; content: Array<{ type: string }> } };
    assert.equal(ok.result.isError, false);
    assert.equal(ok.result.structuredContent.rows[0].value, 2);
    assert.equal(ok.result.content[0].type, "text");

    const denied = (await (
      await handle(post("/mcp", rpc("tools/call", { name: "ontology_search", arguments: { objectType: "LedgerEntry" } })))
    ).json()) as { result: { isError: boolean; structuredContent: { error: string } } };
    assert.equal(denied.result.isError, true);
    assert.equal(denied.result.structuredContent.error, "forbidden");

    const actionDenied = (await (
      await handle(post("/mcp", rpc("tools/call", { name: "ontology_action", arguments: { action: "cancel_order", params: { order_id: "o2" } } })))
    ).json()) as { result: { isError: boolean } };
    assert.equal(actionDenied.result.isError, true);
  });

  it("returns JSON-RPC errors for bad requests, unknown methods and oversize batches", async () => {
    const { handle } = world();
    const bad = (await (await handle(post("/mcp", { hello: 1 }))).json()) as { error: { code: number } };
    assert.equal(bad.error.code, -32600);
    const unknown = (await (await handle(post("/mcp", rpc("resources/list")))).json()) as { error: { code: number } };
    assert.equal(unknown.error.code, -32601);
    const noTool = (await (await handle(post("/mcp", rpc("tools/call", { name: "nope" })))).json()) as { error: { code: number } };
    assert.equal(noTool.error.code, -32602);
    const batch = (await (await handle(post("/mcp", [rpc("ping", undefined, 1), rpc("tools/list", undefined, 2)]))).json()) as Array<{ id: number }>;
    assert.deepEqual(batch.map((m) => m.id), [1, 2]);
    const tooMany = await handle(post("/mcp", Array.from({ length: 21 }, (_, i) => rpc("ping", undefined, i))));
    assert.equal(tooMany.status, 400);
  });
});

describe("file-backed ontology service", () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("seeds on first open and persists committed actions across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ontology-api-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    const first = await openFileBackedService(new OntologyFileStore(file, { now: clock }), { now: clock });
    assert.equal(first.registry.listObjectTypes().length, 6);
    populate(first);
    const handle = createOntologyHttpHandler(first, { authenticate: () => alice });
    const dry = ((await (await handle(post("/tools/ontology_action", { action: "place_order", params: buy }))).json()) as {
      result: { planHash: string };
    }).result;
    const res = await handle(
      post("/tools/ontology_action", { action: "place_order", params: buy, dryRun: false, confirmPlanHash: dry.planHash }),
    );
    assert.equal(res.status, 200);

    const second = await openFileBackedService(new OntologyFileStore(file, { now: clock }), { now: clock });
    assert.equal(second.store.get("Order", "o9")?.account_id, "a1");
    assert.equal(second.store.get("Account", "a2")?.status, "active");
    const search = (await second.callTool(alice, "ontology_search", { objectType: "Order" })) as { total: number };
    assert.equal(search.total, 2);
  });

  it("persists the audit log and policy set across restarts, including dry-run and denied entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ontology-api-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    const first = await openFileBackedService(new OntologyFileStore(file, { now: clock }), { now: clock });
    populate(first);
    const handle = createOntologyHttpHandler(first, { authenticate: () => alice });

    const dry = ((await (await handle(post("/tools/ontology_action", { action: "place_order", params: buy }))).json()) as {
      result: { planHash: string };
    }).result;
    // A denied action (another account's order) must also be audited.
    const denied = await handle(post("/tools/ontology_action", { action: "cancel_order", params: { order_id: "o2" } }));
    assert.equal(denied.status, 403);
    const res = await handle(
      post("/tools/ontology_action", { action: "place_order", params: buy, dryRun: false, confirmPlanHash: dry.planHash }),
    );
    assert.equal(res.status, 200);
    const beforeRestart = first.actions.audit.list();
    assert.deepEqual(beforeRestart.map((e) => e.outcome), ["planned", "denied", "applied"]);
    assert.deepEqual(first.policies.snapshot(), EXCHANGE_POLICIES);

    const second = await openFileBackedService(new OntologyFileStore(file, { now: clock }), { now: clock });
    const restored = second.actions.audit.list();
    assert.deepEqual(restored, beforeRestart);
    assert.deepEqual(AuditLog.verify(restored), { ok: true });
    assert.equal(second.actions.audit.head, first.actions.audit.head);
    assert.deepEqual(second.policies.snapshot(), first.policies.snapshot());

    // The restored chain keeps growing from the persisted head.
    const again = second.actions.execute(alice, "cancel_order", { order_id: "o1" }, { dryRun: true });
    assert.equal(again.status, "planned");
    assert.equal(again.audit.seq, beforeRestart.length);
    assert.equal(again.audit.prev, beforeRestart[beforeRestart.length - 1].hash);
    assert.deepEqual(AuditLog.verify(second.actions.audit.list()), { ok: true });
  });
});
