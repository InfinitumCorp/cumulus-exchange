import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../src/db.mjs";

async function open(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-db-"));
  const db = await openDatabase({ sqlitePath: path.join(dir, "d.sqlite") });
  t.after(() => db.close());
  return db;
}

const insertObject = (q, key, extra = {}) =>
  q(
    `insert into objects (tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at, starred, trashed_at)
     values ($1, 'b', $2, 5, $3, 's', 'p', $4, '{}', 'now', $5, $6)`,
    ["t1", key, `blob_${key}`, extra.type ?? "text/plain", extra.starred ?? 0, extra.trashed ?? null],
  );

test("openDatabase requires sqlitePath or databaseUrl", async () => {
  await assert.rejects(() => openDatabase({}), /sqlitePath or databaseUrl is required/);
});

test("tenant round-trip, counts and isEmpty", async (t) => {
  const db = await open(t);
  assert.equal(db.kind, "sqlite");
  assert.equal(await db.isEmpty(), true);
  assert.equal(await db.getTenant("t1"), null);
  await db.insertTenant({ id: "t1", name: "n", cid: "c1", maxBytes: 100, maxObjects: 3, createdAt: "now" });
  const tenant = await db.getTenantByCid("c1");
  assert.equal(tenant.id, "t1");
  assert.equal(tenant.max_bytes, 100);
  assert.equal(tenant.used_bytes, 0);
  assert.equal(await db.isEmpty(), false);
  assert.deepEqual(await db.counts(), { tenants: 1, buckets: 0, objects: 0, shares: 0, bytes: 0 });
});

test("listObjects filters by view and unknown views fall back to active", async (t) => {
  const db = await open(t);
  await db.insertTenant({ id: "t1", name: "n", cid: "c1", maxBytes: 100, maxObjects: 9, createdAt: "now" });
  await db.transaction(async (q) => {
    await insertObject(q, "a.txt");
    await insertObject(q, "b.txt", { starred: 1 });
    await insertObject(q, "c.png", { type: "image/png" });
    await insertObject(q, "d.txt", { trashed: "yesterday" });
  });
  const keys = async (view) => (await db.listObjects("t1", "b", view)).map((r) => r.object_key);
  assert.deepEqual(await keys(), ["a.txt", "b.txt", "c.png"]);
  assert.deepEqual(await keys("bogus"), ["a.txt", "b.txt", "c.png"]);
  assert.deepEqual(await keys("starred"), ["b.txt"]);
  assert.deepEqual(await keys("photos"), ["c.png"]);
  assert.deepEqual(await keys("trash"), ["d.txt"]);
  assert.equal((await db.getObject("t1", "b", "a.txt")).size_bytes, 5);
  assert.equal(await db.getObject("t1", "b", "missing"), null);
});

test("a failed transaction rolls back and later transactions still run", async (t) => {
  const db = await open(t);
  await db.insertTenant({ id: "t1", name: "n", cid: "c1", maxBytes: 100, maxObjects: 9, createdAt: "now" });
  await assert.rejects(
    db.transaction(async (q) => {
      await insertObject(q, "x.txt");
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal((await db.counts()).objects, 0);
  await db.transaction((q) => insertObject(q, "y.txt"));
  assert.equal((await db.counts()).objects, 1);
});

test("transactions run one at a time", async (t) => {
  const db = await open(t);
  const order = [];
  const slow = db.transaction(async () => {
    order.push("a-start");
    await new Promise((r) => setTimeout(r, 20));
    order.push("a-end");
  });
  const fast = db.transaction(async () => {
    order.push("b");
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["a-start", "a-end", "b"]);
});

test("dump returns every table and close is idempotent", async (t) => {
  const db = await open(t);
  await db.insertTenant({ id: "t1", name: "n", cid: "c1", maxBytes: 100, maxObjects: 9, createdAt: "now" });
  await db.transaction((q) => insertObject(q, "a.txt"));
  const dump = await db.dump();
  assert.deepEqual(Object.keys(dump).sort(), ["activity", "grants", "objects", "shares", "tenants", "versions"]);
  assert.equal(dump.objects.length, 1);
  assert.equal(dump.tenants[0].cid, "c1");
  await db.close();
  await db.close();
});
