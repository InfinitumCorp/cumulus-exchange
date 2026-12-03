import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNTER_NAMES, GAUGE_NAMES, createMetrics } from "../src/metrics.mjs";

/** Sample lines (not # HELP / # TYPE comments) for one metric name. */
function samples(text, name) {
  return text
    .split("\n")
    .filter((line) => line && !line.startsWith("#") && (line.startsWith(`${name} `) || line.startsWith(`${name}{`)));
}

test("every seeded metric is rendered once, with HELP and TYPE, before any update", () => {
  const text = createMetrics().render();
  for (const name of [...GAUGE_NAMES, ...COUNTER_NAMES]) {
    assert.equal(samples(text, name).length, 1, `${name} should appear exactly once`);
    assert.match(text, new RegExp(`# TYPE ${name} (gauge|counter)`));
  }
  assert.match(text, /# TYPE cumulus_auth_failures_total counter/);
  assert.match(text, /# TYPE cumulus_tenants gauge/);
});

test("cumulus_up starts at 1 and the other gauges start at 0", () => {
  const text = createMetrics().render();
  assert.deepEqual(samples(text, "cumulus_up"), ["cumulus_up 1"]);
  assert.deepEqual(samples(text, "cumulus_ready"), ["cumulus_ready 0"]);
});

test("set() on an unlabelled gauge replaces the seeded sample instead of adding a second one", () => {
  const metrics = createMetrics();
  metrics.set("cumulus_tenants", 5);
  metrics.set("cumulus_tenants", 7);
  assert.deepEqual(samples(metrics.render(), "cumulus_tenants"), ["cumulus_tenants 7"]);
});

test("set() on cumulus_ready (called from the readiness check) is a single series", () => {
  const metrics = createMetrics();
  metrics.set("cumulus_ready", 1);
  assert.deepEqual(samples(metrics.render(), "cumulus_ready"), ["cumulus_ready 1"]);
});

test("inc() on an unlabelled counter adds to the seeded series instead of duplicating it", () => {
  const metrics = createMetrics();
  metrics.authFailure();
  metrics.authFailure();
  metrics.quotaDenied();
  const text = metrics.render();
  assert.deepEqual(samples(text, "cumulus_auth_failures_total"), ["cumulus_auth_failures_total 2"]);
  assert.deepEqual(samples(text, "cumulus_quota_denied_total"), ["cumulus_quota_denied_total 1"]);
});

test("request() counts per plane, method and status code, and upper-cases the method", () => {
  const metrics = createMetrics();
  metrics.request("drive", "get", 200);
  metrics.request("drive", "GET", 200);
  metrics.request("drive", "PUT", 500);
  metrics.request("drive", undefined, 404);
  const lines = samples(metrics.render(), "cumulus_http_requests_total").sort();
  assert.deepEqual(lines, [
    'cumulus_http_requests_total{code="200",method="GET",plane="drive"} 2',
    'cumulus_http_requests_total{code="404",method="GET",plane="drive"} 1',
    'cumulus_http_requests_total{code="500",method="PUT",plane="drive"} 1',
  ]);
});

test("label values are escaped for the exposition format", () => {
  const metrics = createMetrics();
  metrics.inc("cumulus_http_requests_total", { plane: 'a"b\\c\nd', method: "GET", code: "200" });
  const line = samples(metrics.render(), "cumulus_http_requests_total")[0];
  assert.equal(line, 'cumulus_http_requests_total{code="200",method="GET",plane="a\\"b\\\\c\\nd"} 1');
});

test("a sample is rendered once per label set, and label order does not split a series", () => {
  const metrics = createMetrics();
  metrics.inc("cumulus_http_requests_total", { plane: "drive", method: "GET", code: "200" });
  metrics.inc("cumulus_http_requests_total", { code: "200", method: "GET", plane: "drive" });
  assert.deepEqual(samples(metrics.render(), "cumulus_http_requests_total"), [
    'cumulus_http_requests_total{code="200",method="GET",plane="drive"} 2',
  ]);
});

test("render() output ends with a newline and has no duplicate sample lines", () => {
  const metrics = createMetrics();
  metrics.set("cumulus_objects", 3);
  metrics.set("cumulus_shares", 1);
  metrics.set("cumulus_bytes_stored", 1024);
  metrics.set("cumulus_last_backup_timestamp_seconds", 1700000000);
  metrics.authFailure();
  metrics.quotaDenied();
  metrics.request("drive", "GET", 200);
  const text = metrics.render();
  assert.equal(text.endsWith("\n"), true);
  const sampleLines = text.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(new Set(sampleLines).size, sampleLines.length, "no sample line may repeat");
});
