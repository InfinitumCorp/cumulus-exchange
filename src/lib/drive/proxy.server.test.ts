import assert from "node:assert/strict";
import test from "node:test";
import { driveProxyHandlers, proxyDrive } from "./proxy.server.ts";

test("proxyDrive: a path the proxy does not own is a 404", async () => {
  const res = await proxyDrive(new Request("http://localhost:8080/not-a-drive-route"));
  assert.equal(res.status, 404);
});

test("proxyDrive: a drive path without SUPABASE_FUNCTION_URL is a 503", async () => {
  const saved = process.env.SUPABASE_FUNCTION_URL;
  delete process.env.SUPABASE_FUNCTION_URL;
  try {
    const res = await proxyDrive(new Request("http://localhost:8080/api/healthz"));
    assert.equal(res.status, 503);
  } finally {
    if (saved !== undefined) process.env.SUPABASE_FUNCTION_URL = saved;
  }
});

test("driveProxyHandlers: one handler per accepted method", () => {
  assert.deepEqual(Object.keys(driveProxyHandlers).sort(), ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);
});
