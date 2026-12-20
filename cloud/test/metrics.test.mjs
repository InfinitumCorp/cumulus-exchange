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

test("label sets that differ only by separator characters stay distinct series", () => {
  const m = createMetrics();
  m.inc("cumulus_http_requests_total", { a: "1,b=2" });
  m.inc("cumulus_http_requests_total", { a: "1", b: "2" });
  const rows = m.render().split("\n").filter((row) => row.startsWith("cumulus_http_requests_total{"));
  assert.equal(rows.length, 2);
});

test("non-finite gauge values render in Prometheus spelling", () => {
  const m = createMetrics();
  m.set("cumulus_objects", Infinity);
  m.set("cumulus_shares", -Infinity);
  m.set("cumulus_tenants", NaN);
  const out = m.render();
  assert.match(out, /^cumulus_objects \+Inf$/m);
  assert.match(out, /^cumulus_shares -Inf$/m);
  assert.match(out, /^cumulus_tenants NaN$/m);
});

test("non-numeric gauge values render as NaN rather than undefined", () => {
  const m = createMetrics();
  m.set("cumulus_objects", undefined);
  m.set("cumulus_shares", null);
  const out = m.render();
  assert.match(out, /^cumulus_objects NaN$/m);
  assert.match(out, /^cumulus_shares NaN$/m);
});

test("counters ignore NaN, infinite, negative and non-numeric increments", () => {
  const m = createMetrics();
  m.inc("cumulus_auth_failures_total", {}, 2);
  for (const bad of [NaN, Infinity, -1, "3", null]) {
    m.inc("cumulus_auth_failures_total", {}, bad);
  }
  assert.match(m.render(), /^cumulus_auth_failures_total 2$/m);
});

test("series labels are copied so later caller mutation cannot alter them", () => {
  const m = createMetrics();
  const labels = { plane: "api" };
  m.inc("cumulus_http_requests_total", labels);
  labels.plane = "mutated";
  assert.match(m.render(), /cumulus_http_requests_total\{plane="api"\} 1/);
  assert.doesNotMatch(m.render(), /mutated/);
});

test("label names invalid for Prometheus are sanitized at render", () => {
  const m = createMetrics();
  m.inc("cumulus_http_requests_total", { "bad-name": "a", "1st": "b" });
  assert.match(m.render(), /cumulus_http_requests_total\{_1st="b",bad_name="a"\} 1/);
});

test("labels that collide after sanitizing are rendered once", () => {
  const m = createMetrics();
  m.inc("cumulus_http_requests_total", { "a-b": "1", a_b: "2" });
  assert.match(m.render(), /cumulus_http_requests_total\{a_b="1"\} 1/);
});

test("metric names invalid for Prometheus are sanitized at render", () => {
  const m = createMetrics();
  m.inc("bad-metric.total");
  const out = m.render();
  assert.match(out, /^bad_metric_total 1$/m);
  assert.match(out, /^# TYPE bad_metric_total counter$/m);
});

test("metric names that collide after sanitizing share one HELP/TYPE block and series", () => {
  const m = createMetrics();
  m.inc("bad-name_total");
  m.inc("bad.name_total");
  const out = m.render();
  assert.equal(out.match(/^# TYPE bad_name_total /gm).length, 1);
  assert.equal(out.match(/^bad_name_total 1$/gm).length, 1);
});

test("null labels are treated as no labels instead of throwing", () => {
  const m = createMetrics();
  m.inc("cumulus_auth_failures_total", null);
  m.set("cumulus_tenants", 3, null);
  const out = m.render();
  assert.match(out, /^cumulus_auth_failures_total 1$/m);
  assert.match(out, /^cumulus_tenants 3$/m);
});

test("unknown HTTP methods collapse into one OTHER series", () => {
  const metrics = createMetrics();
  metrics.request("drive", "FOO", 400);
  metrics.request("drive", "BAR", 400);
  const out = metrics.render();
  assert.match(out, /cumulus_http_requests_total\{code="400",method="OTHER",plane="drive"\} 2/);
  assert.doesNotMatch(out, /FOO|BAR/);
});

test("non-object labels are ignored instead of becoming per-character labels", () => {
  const m = createMetrics();
  m.inc("cumulus_auth_failures_total", "ab");
  m.set("cumulus_tenants", 2, ["x"]);
  const out = m.render();
  assert.match(out, /^cumulus_auth_failures_total 1$/m);
  assert.match(out, /^cumulus_tenants 2$/m);
});

test("undefined and null label values are dropped rather than rendered as text", () => {
  const m = createMetrics();
  m.inc("cumulus_quota_denied_total", { tenant: undefined, bucket: null, plane: "drive" });
  const out = m.render();
  assert.match(out, /^cumulus_quota_denied_total\{plane="drive"\} 1$/m);
  assert.doesNotMatch(out, /undefined|null/);
});

test("request() with a missing plane or status code uses a stable placeholder", () => {
  const m = createMetrics();
  m.request(undefined, "GET", undefined);
  const out = m.render();
  assert.match(out, /^cumulus_http_requests_total\{code="unknown",method="GET",plane="unknown"\} 1$/m);
  assert.doesNotMatch(out, /undefined/);
});

test("metric names matching Object.prototype members do not leak inherited HELP text", () => {
  const m = createMetrics();
  m.set("constructor", 1);
  m.set("toString", 2);
  const out = m.render();
  assert.match(out, /^# HELP constructor constructor$/m);
  assert.match(out, /^# HELP toString toString$/m);
  assert.doesNotMatch(out, /function|\[native code\]/);
});

test("render types a metric by how it was recorded, not by its name suffix", () => {
  const m = createMetrics();
  m.inc("custom_events", {}, 2);
  m.set("custom_gauge_total", 3);
  const out = m.render();
  assert.match(out, /# TYPE custom_events counter\n/);
  assert.match(out, /# TYPE custom_gauge_total gauge\n/);
});

test("inc and set ignore missing or non-string metric names", () => {
  const m = createMetrics();
  const before = m.render();
  m.inc(undefined);
  m.inc(null, {}, 1);
  m.inc("");
  m.set(undefined, 1);
  m.set(42, 1);
  assert.equal(m.render(), before);
});

test("a name used as both gauge and counter renders a single TYPE block", () => {
  const m = createMetrics();
  m.set("clash", 1);
  m.inc("clash");
  const out = m.render();
  assert.equal(out.match(/# TYPE clash /g).length, 1);
  assert.match(out, /# TYPE clash gauge\n/);
  assert.doesNotMatch(out, /clash 2|clash 1\nclash 1/);
});

test("a gauge value that cannot be coerced to a number renders NaN instead of throwing", () => {
  const m = createMetrics();
  m.set("weird_symbol", Symbol("x"));
  m.set("weird_object", { valueOf() { throw new Error("boom"); } });
  const out = m.render();
  assert.match(out, /^weird_symbol NaN$/m);
  assert.match(out, /^weird_object NaN$/m);
});

test("a label value that cannot be stringified is dropped instead of throwing from inc/set", () => {
  const m = createMetrics();
  const bad = Object.create(null);
  assert.doesNotThrow(() => m.inc("lbl_total", { a: bad, b: "ok" }));
  assert.doesNotThrow(() => m.set("lbl_gauge", 1, { a: bad }));
  const out = m.render();
  assert.match(out, /^lbl_total\{b="ok"\} 1$/m);
  assert.match(out, /^lbl_gauge 1$/m);
});

test("request() with a method or status code that cannot be stringified does not throw", () => {
  const m = createMetrics();
  const bad = Object.create(null);
  assert.doesNotThrow(() => m.request("api", bad, bad));
  const row = m.render().split("\n").find((r) => r.startsWith("cumulus_http_requests_total{"));
  assert.match(row, /code="unknown"/);
  assert.match(row, /method="OTHER"/);
});
