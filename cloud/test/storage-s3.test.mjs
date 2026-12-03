import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createS3Driver } from "../src/storage.mjs";

// Loopback-only S3 stub. It records every request so the tests can assert the
// exact DELETE the S3 driver sends, without Docker or a live bucket.
const GOOD_BLOB = "0123456789abcdef0123456789abcdef";
const BUCKET = "cumulus-test";

async function withS3Stub(fn, { deleteStatus = 204 } = {}) {
  const objects = new Map();
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const [bucket, ...rest] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const key = rest.join("/");
      requests.push({ method: req.method, bucket, key });
      if (req.method === "PUT") {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { etag: '"stub"' });
        return res.end();
      }
      if (req.method === "GET") {
        if (!objects.has(key)) {
          res.writeHead(404, { "content-type": "application/xml" });
          return res.end("<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>");
        }
        const body = objects.get(key);
        res.writeHead(200, { "content-length": String(body.length) });
        return res.end(body);
      }
      if (req.method === "DELETE") {
        if (deleteStatus !== 204) {
          res.writeHead(deleteStatus, { "content-type": "application/xml" });
          return res.end("<Error><Code>AccessDenied</Code><Message>denied</Message></Error>");
        }
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(405);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const driver = createS3Driver({
    endpoint: `http://127.0.0.1:${port}`,
    bucket: BUCKET,
    accessKeyId: "stub-access",
    secretAccessKey: "stub-secret",
    region: "us-east-1",
    loopbackOnly: true,
  });
  try {
    return await fn(driver, { objects, requests });
  } finally {
    driver.client.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("s3 driver reports its kind and stores bytes under tenants/<tenant>/<blob>", async () => {
  await withS3Stub(async (driver, { objects }) => {
    assert.equal(driver.kind, "s3");
    await driver.put("tenant_a", GOOD_BLOB, Buffer.from("hello"));
    assert.equal(objects.get(`tenants/tenant_a/${GOOD_BLOB}`).toString("utf8"), "hello");
  });
});

test("s3 driver delete sends a DELETE for the same key that put wrote", async () => {
  await withS3Stub(async (driver, { objects, requests }) => {
    const bytes = Buffer.from([0, 1, 2, 254, 255]);
    await driver.put("tenant_a", GOOD_BLOB, bytes);
    assert.deepEqual(await driver.get("tenant_a", GOOD_BLOB), bytes);
    await driver.delete("tenant_a", GOOD_BLOB);
    assert.equal(objects.has(`tenants/tenant_a/${GOOD_BLOB}`), false);
    assert.deepEqual(requests.at(-1), { method: "DELETE", bucket: BUCKET, key: `tenants/tenant_a/${GOOD_BLOB}` });
    await assert.rejects(driver.get("tenant_a", GOOD_BLOB));
  });
});

test("s3 driver delete is quiet when the object is already gone", async () => {
  await withS3Stub(async (driver) => {
    await driver.delete("tenant_a", GOOD_BLOB);
    await driver.delete("tenant_a", GOOD_BLOB);
  });
});

test("s3 driver surfaces a refused DELETE instead of reporting success", async () => {
  await withS3Stub(
    async (driver, { objects }) => {
      await driver.put("tenant_a", GOOD_BLOB, Buffer.from("keep"));
      await assert.rejects(driver.delete("tenant_a", GOOD_BLOB));
      assert.equal(objects.has(`tenants/tenant_a/${GOOD_BLOB}`), true);
    },
    { deleteStatus: 403 },
  );
});

test("s3 driver refuses unsafe ids before sending any request", async () => {
  await withS3Stub(async (driver, { requests }) => {
    await assert.rejects(driver.delete("../escape", GOOD_BLOB), /Unsafe tenant id/);
    await assert.rejects(driver.delete("tenant_a", "../../etc/passwd"), /Unsafe blob id/);
    assert.equal(requests.length, 0);
  });
});

test("s3 driver with loopbackOnly refuses a non-loopback endpoint", () => {
  assert.throws(
    () =>
      createS3Driver({
        endpoint: "https://s3.example.com",
        bucket: BUCKET,
        accessKeyId: "stub-access",
        secretAccessKey: "stub-secret",
        loopbackOnly: true,
      }),
    /only accept a loopback endpoint/,
  );
});
