import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LineageGraph, lineageId, seedExchangeLineage } from "./lineage.ts";
import { OntologyRegistry } from "./registry.ts";
import { seedExchangeOntology } from "./seed.ts";
import { OntologyValidationError } from "./types.ts";

const fixedClock = () => new Date("2026-12-20T11:30:00.000Z");

function seeded() {
  const registry = seedExchangeOntology(new OntologyRegistry({ now: fixedClock }));
  return { registry, graph: seedExchangeLineage(registry, { now: fixedClock }) };
}

const ids = (entries: { node: { id: string } }[]) => entries.map((e) => e.node.id);

describe("ontology lineage graph", () => {
  it("derives object, field, link and metric nodes from the registry", () => {
    const { graph } = seeded();
    assert.equal(graph.getNode("object:Trade")?.kind, "object_type");
    assert.equal(graph.getNode("field:Trade.price_cents")?.kind, "field");
    assert.equal(graph.getNode("link:fills")?.kind, "link_type");
    assert.equal(graph.getNode("metric:volume")?.kind, "metric");
    assert.equal(graph.getNode("metric:volume")?.createdAt, "2026-12-20T11:30:00.000Z");
    const volumeInputs = ids(graph.upstreamOf("metric:volume", { maxDepth: 1 }));
    assert.deepEqual(volumeInputs, ["field:Trade.price_cents", "field:Trade.quantity"]);
    assert.deepEqual(ids(graph.upstreamOf("metric:open_order_count", { maxDepth: 1 })), ["field:Order.status"]);
  });

  it("field-level impact reaches only the metrics and consumers that use that column", () => {
    const { graph } = seeded();
    const impact = ids(graph.impactOf("field:Trade.realized_pnl_cents"));
    assert.ok(impact.includes("metric:realised_pnl"));
    assert.ok(impact.includes("consumer:risk_dashboard"));
    assert.ok(impact.includes("consumer:ontology_agent"));
    assert.ok(!impact.includes("metric:volume"), "volume does not read realized_pnl_cents");

    const priceImpact = ids(graph.impactOf("field:Trade.price_cents"));
    assert.ok(priceImpact.includes("metric:volume"));
    assert.ok(!priceImpact.includes("consumer:risk_dashboard"));
  });

  it("object-level impact includes its fields, links and everything downstream", () => {
    const { graph } = seeded();
    const impact = graph.impactOf("object:Trade");
    const nodes = ids(impact);
    for (const id of ["field:Trade.quantity", "link:fills", "link:records", "metric:volume", "metric:realised_pnl"]) {
      assert.ok(nodes.includes(id), id);
    }
    const volume = impact.find((e) => e.node.id === "metric:volume")!;
    assert.equal(volume.depth, 2);
    assert.deepEqual(volume.path[0], "object:Trade");
    assert.equal(volume.path.at(-1), "metric:volume");
    assert.equal(new Set(nodes).size, nodes.length, "each node reported once");
  });

  it("impact from an upstream source crosses transformations into consumers", () => {
    const { graph } = seeded();
    const consumers = graph.affectedConsumers("source:matching_engine_fills").map((n) => n.id);
    assert.deepEqual(consumers, ["consumer:ontology_agent", "consumer:ontology_api", "consumer:risk_dashboard"]);
    const viaTransform = graph.impactOf("source:matching_engine_fills").find((e) => e.node.id === "metric:realised_pnl");
    assert.ok(viaTransform);
    assert.equal(graph.affectedConsumers("source:accounts_table").length, 0);
  });

  it("respects maxDepth and kind filters", () => {
    const { graph } = seeded();
    const d1 = graph.impactOf("source:order_events", { maxDepth: 1 });
    assert.deepEqual(ids(d1), ["transform:normalise_orders"]);
    const metrics = graph.impactOf("source:order_events", { kinds: ["metric"] });
    assert.deepEqual(ids(metrics), ["metric:open_order_count"]);
    assert.throws(() => graph.impactOf("source:order_events", { maxDepth: 0 }), OntologyValidationError);
  });

  it("impact and provenance queries reject unknown nodes", () => {
    const { graph } = seeded();
    assert.throws(() => graph.impactOf("source:does_not_exist"), OntologyValidationError);
    assert.throws(() => graph.upstreamOf("consumer:does_not_exist"), OntologyValidationError);
  });

  it("provenance walks back to raw sources", () => {
    const { graph } = seeded();
    const sources = graph.upstreamOf("consumer:risk_dashboard", { kinds: ["source"] });
    assert.deepEqual(ids(sources), ["source:matching_engine_fills"]);
  });

  it("rejects cycles, self-loops, unknown nodes and disallowed flows", () => {
    const { graph } = seeded();
    assert.throws(
      () => graph.addEdge("consumer:ontology_agent", "source:order_events", "feeds"),
      /consumer cannot flow into source/,
    );
    graph.addNode({ id: lineageId.transformation("a"), kind: "transformation", label: "a" });
    graph.addNode({ id: lineageId.transformation("b"), kind: "transformation", label: "b" });
    graph.addEdge("transform:a", "transform:b", "feeds");
    assert.throws(() => graph.addEdge("transform:b", "transform:a", "feeds"), /cycle/);
    assert.throws(() => graph.addEdge("transform:a", "transform:a", "feeds"), /self-loop/);
    assert.throws(() => graph.addEdge("transform:a", "transform:missing", "feeds"), /unknown node/);
    assert.throws(() => graph.addEdge("object:Trade", "field:Order.status", "contains"), /contains edges/);
    assert.throws(() => graph.addEdge("object:Trade", "field:Trade.quantity", "feeds"), /contains edge/);
  });

  it("validates node ids and registry references", () => {
    const { graph } = seeded();
    assert.throws(() => graph.addNode({ id: "bad id", kind: "source", label: "x" }), /invalid node id/);
    assert.throws(() => graph.addNode({ id: "metric:x", kind: "source", label: "x" }), /does not match kind/);
    assert.throws(
      () => graph.addNode({ id: "field:Trade.nope", kind: "field", label: "x", objectType: "Trade", property: "nope" }),
      /not on Trade/,
    );
    assert.throws(() => graph.addNode({ id: "metric:ghost", kind: "metric", label: "x", ref: "ghost" }), /not registered/);
    assert.throws(() => graph.addNode({ id: "object:Trade", kind: "object_type", label: "x", ref: "Ghost" }), /not registered/);
  });

  it("is idempotent: re-syncing and re-adding edges creates no duplicates", () => {
    const { graph, registry } = seeded();
    const before = graph.snapshot();
    graph.syncFromRegistry(registry);
    graph.addEdge("metric:volume", "consumer:ontology_agent", "reads");
    assert.deepEqual(graph.snapshot(), before);
  });

  it("picks up new fields after a schema change", () => {
    const { graph, registry } = seeded();
    const trade = registry.getObjectType("Trade")!;
    registry.updateObjectType("Trade", {
      ...trade,
      properties: { ...trade.properties, venue: { type: "string" } },
    });
    graph.syncFromRegistry();
    assert.equal(graph.getNode("field:Trade.venue")?.kind, "field");
    assert.ok(ids(graph.impactOf("object:Trade", { maxDepth: 1 })).includes("field:Trade.venue"));
  });

  it("nodes and edges are immutable records", () => {
    const { graph } = seeded();
    const edges = graph.listEdges();
    edges[0]!.to = "tampered";
    assert.notEqual(graph.listEdges()[0]!.to, "tampered");
  });

  it("round-trips through a JSON snapshot with timestamps preserved and re-validated", () => {
    const { graph, registry } = seeded();
    const json = JSON.parse(JSON.stringify(graph.snapshot()));
    const restored = LineageGraph.fromSnapshot(json, { registry, now: () => new Date("2030-01-01T00:00:00Z") });
    assert.deepEqual(restored.snapshot(), graph.snapshot());
    assert.deepEqual(
      ids(restored.impactOf("field:Trade.realized_pnl_cents")),
      ids(graph.impactOf("field:Trade.realized_pnl_cents")),
    );

    const cyclic = structuredClone(json);
    cyclic.edges.push({ from: "consumer:risk_dashboard", to: "metric:realised_pnl", kind: "reads", recordedAt: "x" });
    assert.throws(() => LineageGraph.fromSnapshot(cyclic, { registry }), OntologyValidationError);
  });

  it("affectedConsumers returns only consumer nodes downstream of a field and rejects unknown ids", () => {
    const { graph } = seeded();
    const consumers = graph.affectedConsumers("field:Trade.price_cents");
    assert.ok(consumers.length > 0);
    assert.ok(consumers.every((n) => n.kind === "consumer"));
    assert.throws(() => graph.affectedConsumers("field:Nope.nothing"), OntologyValidationError);
  });

  it("maxDepth 1 limits downstream results to direct dependents", () => {
    const { graph } = seeded();
    const all = graph.impactOf("field:Trade.price_cents");
    const direct = graph.impactOf("field:Trade.price_cents", { maxDepth: 1 });
    assert.ok(direct.length > 0);
    assert.ok(direct.length <= all.length);
    for (const id of ids(direct)) assert.ok(ids(all).includes(id));
  });

  it("upstreamOf maxDepth 1 is a subset of the unlimited upstream set", () => {
    const { graph } = seeded();
    const direct = ids(graph.upstreamOf("metric:volume", { maxDepth: 1 }));
    const all = ids(graph.upstreamOf("metric:volume"));
    assert.ok(direct.length > 0);
    for (const id of direct) assert.ok(all.includes(id));
    assert.ok(all.length >= direct.length);
  });

  it("impactOf kinds filter returns only the requested node kinds", () => {
    const { graph } = seeded();
    const all = graph.impactOf("field:Trade.price_cents");
    const onlyMetrics = graph.impactOf("field:Trade.price_cents", { kinds: ["metric"] });
    assert.ok(onlyMetrics.every((e) => e.node.kind === "metric"));
    assert.ok(onlyMetrics.length <= all.length);
  });

  it("impactOf and upstreamOf never include the start node", () => {
    const { graph } = seeded();
    assert.ok(!ids(graph.impactOf("field:Trade.price_cents")).includes("field:Trade.price_cents"));
    assert.ok(!ids(graph.upstreamOf("metric:volume")).includes("metric:volume"));
  });

  it("fromSnapshot rejects edges that reference unknown nodes", () => {
    const { graph, registry } = seeded();
    const snap = structuredClone(JSON.parse(JSON.stringify(graph.snapshot())));
    snap.edges.push({ from: "consumer:ghost", to: "metric:volume", kind: "reads", recordedAt: "2026-12-20T11:30:00.000Z" });
    assert.throws(() => LineageGraph.fromSnapshot(snap, { registry }), OntologyValidationError);
  });

  it("impact results are deterministic across independent rebuilds and snapshot restores", () => {
    const a = seeded().graph;
    const b = seeded().graph;
    const restored = LineageGraph.fromSnapshot(a.snapshot(), { registry: seeded().registry });
    const start = "field:Trade.price_cents";
    assert.deepEqual(ids(a.impactOf(start)), ids(b.impactOf(start)));
    assert.deepEqual(ids(a.impactOf(start)), ids(restored.impactOf(start)));
    assert.deepEqual(ids(a.upstreamOf("metric:volume")), ids(restored.upstreamOf("metric:volume")));
  });
});
