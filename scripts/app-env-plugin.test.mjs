import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_ENV_ROUTE, appEnvPlugin } from "./app-env-plugin.mjs";

function setup(env) {
  const plugin = appEnvPlugin();
  let handler;
  plugin.configureServer({ config: { env }, middlewares: { use: (fn) => (handler = fn) } });
  return (url, method) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
    let nexted = false;
    handler({ url, method }, res, () => (nexted = true));
    return { res, nexted };
  };
}

test("plugin is dev-only", () => {
  assert.equal(appEnvPlugin().apply, "serve");
});

test("serves resolved env as JSON on GET, ignoring the query string", () => {
  const call = setup({ VITE_AUTH_ENABLED: "true" });
  const { res, nexted } = call(`${APP_ENV_ROUTE}?x=1`, "GET");
  assert.equal(nexted, false);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(res.headers["cache-control"], "no-cache");
  assert.deepEqual(JSON.parse(res.body.toString()), { VITE_AUTH_ENABLED: "true" });
  assert.equal(res.headers["content-length"], String(res.body.byteLength));
});

test("passes through other paths and non-GET methods; missing method counts as GET", () => {
  const call = setup({});
  assert.equal(call("/other", "GET").nexted, true);
  assert.equal(call(APP_ENV_ROUTE, "POST").nexted, true);
  assert.equal(call(`${APP_ENV_ROUTE}/x`, "GET").nexted, true);
  assert.equal(call(APP_ENV_ROUTE, undefined).nexted, false);
});
