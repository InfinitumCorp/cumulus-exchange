import assert from "node:assert/strict";
import test from "node:test";
import { CompiledQuery } from "kysely";
import type { PGlite } from "@electric-sql/pglite";
import { pgliteDialect } from "./pglite-dialect.ts";

type Call = { sql: string; params: unknown[] };

function fakeClient(rows: unknown[] = [], affectedRows?: number) {
  const calls: Call[] = [];
  const client = {
    async query(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      return { rows, affectedRows, fields: [] };
    },
  };
  return { client: client as unknown as PGlite, calls };
}

test("driver resolves the client lazily, once", async () => {
  const { client } = fakeClient();
  let resolved = 0;
  const driver = pgliteDialect(async () => {
    resolved += 1;
    return client;
  }).createDriver();
  assert.equal(resolved, 0);
  const con = await driver.acquireConnection();
  await driver.releaseConnection(con);
  await driver.acquireConnection();
  assert.equal(resolved, 1);
});

test("single connection is handed out in FIFO order and release rejects foreign connections", async () => {
  const { client } = fakeClient();
  const driver = pgliteDialect(() => client).createDriver();
  const first = await driver.acquireConnection();
  const order: string[] = [];
  const second = driver.acquireConnection().then((c) => {
    order.push("second");
    return c;
  });
  const third = driver.acquireConnection().then((c) => {
    order.push("third");
    return c;
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, []);
  await assert.rejects(driver.releaseConnection({} as never), /Invalid connection/);
  await driver.releaseConnection(first);
  assert.equal(await second, first);
  await driver.releaseConnection(first);
  assert.equal(await third, first);
  assert.deepEqual(order, ["second", "third"]);
  await driver.releaseConnection(first);
  // Queue drained: the next acquire gets a fresh connection immediately.
  const fresh = await driver.acquireConnection();
  assert.notEqual(fresh, first);
});

test("executeQuery forwards SQL/params and reports affected rows only when present", async () => {
  const withCount = fakeClient([{ a: 1 }], 3);
  const driver = pgliteDialect(() => withCount.client).createDriver();
  const con = await driver.acquireConnection();
  const params = [1, "x"];
  const result = await con.executeQuery(CompiledQuery.raw("select $1, $2", params));
  assert.deepEqual(result, { numAffectedRows: 3n, rows: [{ a: 1 }] });
  assert.deepEqual(withCount.calls, [{ sql: "select $1, $2", params: [1, "x"] }]);
  assert.notEqual(withCount.calls[0].params, params, "parameters are copied");

  const noCount = fakeClient([{ b: 2 }]);
  const con2 = await pgliteDialect(() => noCount.client).createDriver().acquireConnection();
  assert.deepEqual(await con2.executeQuery(CompiledQuery.raw("select 1")), { rows: [{ b: 2 }] });
});

test("streamQuery yields chunks and rejects bad chunk sizes", async () => {
  const { client } = fakeClient([1, 2, 3, 4, 5]);
  const con = await pgliteDialect(() => client).createDriver().acquireConnection();
  const chunks: unknown[][] = [];
  for await (const part of con.streamQuery!(CompiledQuery.raw("select"), 2)) chunks.push(part.rows);
  assert.deepEqual(chunks, [[1, 2], [3, 4], [5]]);
  for (const size of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(async () => {
      for await (const _ of con.streamQuery!(CompiledQuery.raw("select"), size)) void _;
    }, /chunkSize/);
  }
});

test("transactions issue begin/isolation/commit/rollback and destroy keeps the shared client open", async () => {
  const { client, calls } = fakeClient();
  let closed = false;
  (client as unknown as { close: () => void }).close = () => {
    closed = true;
  };
  const driver = pgliteDialect(() => client).createDriver();
  const con = await driver.acquireConnection();
  await driver.beginTransaction(con, {});
  await driver.commitTransaction(con);
  await driver.beginTransaction(con, { isolationLevel: "serializable" });
  await driver.rollbackTransaction(con);
  assert.deepEqual(
    calls.map((c) => c.sql),
    ["begin", "commit", "start transaction isolation level serializable", "rollback"],
  );
  await driver.destroy();
  assert.equal(closed, false);
});
