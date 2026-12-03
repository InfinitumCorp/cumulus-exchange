import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { openDatabase } from "../src/db.mjs";

let dir;
let db;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "cumulus-db-"));
  db = await openDatabase({ sqlitePath: join(dir, "test.sqlite") });
});

after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function addObject(tenantId, key, extra = {}) {
  const row = {
    tenant_id: tenantId,
    bucket: "default",
    object_key: key,
    size_bytes: extra.size ?? 10,
    blob_id: `blob-${tenantId}-${key}`,
    sha256: "a".repeat(64),
    plaintext_sha256: "b".repeat(64),
    content_type: extra.contentType ?? "application/octet-stream",
    envelope_json: "{}",
    created_at: "2026-12-03T00:00:00.000Z",
  };
  await db.query(
    `insert into objects (tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256,
       content_type, envelope_json, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [row.tenant_id, row.bucket, row.object_key, row.size_bytes, row.blob_id, row.sha256,
      row.plaintext_sha256, row.content_type, row.envelope_json, row.created_at],
  );
  if (extra.trashed) await db.query("update objects set trashed_at = $1 where object_key = $2", ["2026-12-03", key]);
  if (extra.starred) await db.query("update objects set starred = 1 where object_key = $1", [key]);
  if (extra.previewClass) {
    await db.query("update objects set preview_class = $1 where object_key = $2", [extra.previewClass, key]);
  }
}

test("openDatabase needs a sqlite path or a database URL", async () => {
  await assert.rejects(() => openDatabase({}), /sqlitePath or databaseUrl is required/);
});

test("openDatabase refuses a live Supabase URL before connecting", async () => {
  await assert.rejects(
    () => openDatabase({ databaseUrl: "postgres://user:pw@db.example.supabase.co:5432/postgres" }),
    /Refusing live Supabase target/,
  );
});

test("a fresh database is empty and reports zero counts", async () => {
  assert.equal(db.kind, "sqlite");
  assert.equal(await db.isEmpty(), true);
  assert.deepEqual(await db.counts(), { tenants: 0, objects: 0, shares: 0, bytes: 0 });
  assert.equal(await db.getTenant("missing"), null);
  assert.equal(await db.getTenantByCid("cid_missing"), null);
});

test("insertTenant stores a tenant that reads back with numeric quotas and zero usage", async () => {
  await db.insertTenant({
    id: "t_1",
    name: "Alpha",
    cid: "cid_alpha",
    maxBytes: 1000,
    maxObjects: 5,
    createdAt: "2026-12-03T00:00:00.000Z",
  });
  const byId = await db.getTenant("t_1");
  assert.equal(byId.name, "Alpha");
  assert.equal(byId.max_bytes, 1000);
  assert.equal(byId.max_objects, 5);
  assert.equal(byId.used_bytes, 0);
  assert.equal(byId.used_objects, 0);
  const byCid = await db.getTenantByCid("cid_alpha");
  assert.equal(byCid.id, "t_1");
  assert.equal(await db.isEmpty(), false);
});

test("duplicate tenant names or CIDs are refused by the schema", async () => {
  await assert.rejects(() =>
    db.insertTenant({ id: "t_2", name: "Alpha", cid: "cid_other", maxBytes: 1, maxObjects: 1,
      createdAt: "2026-12-03T00:00:00.000Z" }),
  );
  await assert.rejects(() =>
    db.insertTenant({ id: "t_3", name: "Beta", cid: "cid_alpha", maxBytes: 1, maxObjects: 1,
      createdAt: "2026-12-03T00:00:00.000Z" }),
  );
});

test("listObjects shows active objects by default and hides trashed ones", async () => {
  await addObject("t_1", "a.txt", { size: 100 });
  await addObject("t_1", "b.txt", { size: 200, trashed: true });
  await addObject("t_1", "c.txt", { size: 300, starred: true });
  const active = await db.listObjects("t_1", "default");
  assert.deepEqual(active.map((row) => row.object_key), ["a.txt", "c.txt"]);
  assert.equal(typeof active[0].size_bytes, "number");
  assert.equal(active[1].starred, 1);
});

test("listObjects trash, starred and photos views filter as documented", async () => {
  await addObject("t_1", "d.jpg", { contentType: "image/jpeg" });
  await addObject("t_1", "e.bin", { previewClass: "image" });
  const trash = await db.listObjects("t_1", "default", "trash");
  assert.deepEqual(trash.map((row) => row.object_key), ["b.txt"]);
  const starred = await db.listObjects("t_1", "default", "starred");
  assert.deepEqual(starred.map((row) => row.object_key), ["c.txt"]);
  const photos = await db.listObjects("t_1", "default", "photos");
  assert.deepEqual(photos.map((row) => row.object_key), ["d.jpg", "e.bin"]);
});

test("an unknown listObjects view falls back to the active view", async () => {
  const fallback = await db.listObjects("t_1", "default", "bogus");
  const active = await db.listObjects("t_1", "default");
  assert.deepEqual(fallback, active);
});

test("listObjects is scoped to the tenant and bucket", async () => {
  await db.insertTenant({ id: "t_9", name: "Other", cid: "cid_other9", maxBytes: 1, maxObjects: 1,
    createdAt: "2026-12-03T00:00:00.000Z" });
  assert.deepEqual(await db.listObjects("t_9", "default"), []);
  assert.deepEqual(await db.listObjects("t_1", "elsewhere"), []);
});

test("projectUsage and counts sum across tenants", async () => {
  const usage = await db.projectUsage();
  assert.equal(usage.usedBytes, 0);
  assert.equal(usage.usedObjects, 0);
  const counts = await db.counts();
  assert.equal(counts.tenants, 2);
  assert.equal(counts.objects, 5);
  assert.equal(counts.shares, 0);
});

test("getObject returns the row with a numeric size", async () => {
  const row = await db.getObject("t_1", "default", "a.txt");
  assert.equal(row.size_bytes, 100);
  assert.equal(await db.getObject("t_1", "default", "nope.txt"), null);
});

test("transaction commits on success and rolls back when the callback throws", async () => {
  const result = await db.transaction(async (q) => {
    await q("update tenants set used_objects = used_objects + 1 where id = $1", ["t_1"]);
    return "ok";
  });
  assert.equal(result, "ok");
  assert.equal((await db.getTenant("t_1")).used_objects, 1);

  await assert.rejects(() =>
    db.transaction(async (q) => {
      await q("update tenants set used_objects = used_objects + 1 where id = $1", ["t_1"]);
      throw new Error("boom");
    }),
  );
  assert.equal((await db.getTenant("t_1")).used_objects, 1);
});

test("dump returns tenants, objects and shares in a stable order", async () => {
  const dump = await db.dump();
  assert.deepEqual(dump.tenants.map((row) => row.id), ["t_1", "t_9"]);
  assert.equal(dump.objects.length, 5);
  assert.deepEqual(dump.shares, []);
});

test("close is safe to call twice", async () => {
  const local = await openDatabase({ sqlitePath: join(dir, "second.sqlite") });
  await local.close();
  await local.close();
});
