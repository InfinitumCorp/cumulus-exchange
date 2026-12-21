import assert from "node:assert/strict";
import test from "node:test";
import { createMetrics } from "../src/metrics.mjs";

/** Sample lines ("name{labels} value") keyed by series, failing on any duplicate series. */
function samples(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const at = line.lastIndexOf(" ");
    const series = line.slice(0, at);
    assert.equal(out.has(series), false, `duplicate series ${series}`);
    out.set(series, Number(line.slice(at + 1)));
  }
  return out;
}

test("updating a default series replaces it instead of adding a duplicate sample", () => {
  const metrics = createMetrics();
  metrics.authFailure();
  metrics.authFailure();
  metrics.quotaDenied();
  metrics.set("cumulus_ready", 1);
  metrics.set("cumulus_objects", 7);
  const got = samples(metrics.render());
  assert.equal(got.get("cumulus_auth_failures_total"), 2);
  assert.equal(got.get("cumulus_quota_denied_total"), 1);
  assert.equal(got.get("cumulus_ready"), 1);
  assert.equal(got.get("cumulus_objects"), 7);
  assert.equal(got.get("cumulus_up"), 1);
  assert.equal(got.get("cumulus_tenants"), 0);
});

test("labelled request counters are one series per label set, in any label order", () => {
  const metrics = createMetrics();
  metrics.request("drive", "get", 200);
  metrics.request("drive", "GET", 200);
  metrics.inc("cumulus_http_requests_total", { method: "GET", code: "200", plane: "drive" });
  metrics.request("drive", "put", 403);
  const got = samples(metrics.render());
  assert.equal(got.get('cumulus_http_requests_total{code="200",method="GET",plane="drive"}'), 3);
  assert.equal(got.get('cumulus_http_requests_total{code="403",method="PUT",plane="drive"}'), 1);
});

test("label values are escaped so a hostile value cannot break the exposition format", () => {
  const metrics = createMetrics();
  metrics.inc("cumulus_http_requests_total", { plane: 'a"b\\c\nd', method: "GET", code: "200" });
  const text = metrics.render();
  assert.ok(text.includes('plane="a\\"b\\\\c\\nd"'), text);
  // Every non-comment line is still one physical sample line.
  for (const line of text.split("\n")) {
    if (line) assert.match(line, /^(#|cumulus_)/);
  }
});

test("render emits one HELP and TYPE per metric, with _total names typed as counters", () => {
  const metrics = createMetrics();
  metrics.request("drive", "GET", 200);
  metrics.request("drive", "GET", 404);
  const lines = metrics.render().split("\n");
  const count = (prefix) => lines.filter((l) => l.startsWith(prefix)).length;
  assert.equal(count("# TYPE cumulus_http_requests_total counter"), 1);
  assert.equal(count("# HELP cumulus_http_requests_total "), 1);
  assert.equal(count("# TYPE cumulus_up gauge"), 1);
  assert.ok(metrics.render().endsWith("\n"));
});
