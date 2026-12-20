import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openDatabase } from "../src/db.mjs";

async function withDb(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-db-"));
  const file = path.join(dir, "d.sqlite");
  const db = await openDatabase({ sqlitePath: file });
  try {
    await fn(db, file);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const tenant = (id) => ({ id, name: `n-${id}`, cid: `c-${id}`, maxBytes: 100, maxObjects: 5, createdAt: "t" });

async function insertObject(db, key, extra = {}) {
  await db.query(
    `insert into objects (tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at, trashed_at, starred)
     values ($1,'b',$2,3,$3,'s','p',$4,'{}','t',$5,$6)`,
    ["t1", key, `blob-${key}`, extra.type ?? "text/plain", extra.trashed ?? null, extra.starred ?? 0],
  );
}

test("openDatabase requires sqlitePath or databaseUrl", async () => {
  await assert.rejects(openDatabase({}), /sqlitePath or databaseUrl is required/);
});

test("reopening an existing sqlite file keeps data and tolerates the parity columns already existing", async () => {
  await withDb(async (db, file) => {
    await db.insertTenant(tenant("t1"));
    await db.close();
    const again = await openDatabase({ sqlitePath: file });
    try {
      assert.equal((await again.getTenantByCid("c-t1")).id, "t1");
    } finally {
      await again.close();
    }
  });
});

test("listObjects filters by view", async () => {
  await withDb(async (db) => {
    await db.insertTenant(tenant("t1"));
    await insertObject(db, "a.txt");
    await insertObject(db, "b.txt", { starred: 1 });
    await insertObject(db, "c.png", { type: "image/png" });
    await insertObject(db, "d.txt", { trashed: "x" });
    const keys = async (view) => (await db.listObjects("t1", "b", view)).map((r) => r.object_key);
    assert.deepEqual(await keys(), ["a.txt", "b.txt", "c.png"]);
    assert.deepEqual(await keys("starred"), ["b.txt"]);
    assert.deepEqual(await keys("photos"), ["c.png"]);
    assert.deepEqual(await keys("trash"), ["d.txt"]);
    assert.deepEqual(await keys("bogus"), ["a.txt", "b.txt", "c.png"]);
  });
});

test("a failed transaction rolls back and the next one still runs", async () => {
  await withDb(async (db) => {
    await assert.rejects(
      db.transaction(async (q) => {
        await q("insert into tenants (id, name, cid, max_bytes, max_objects, used_bytes, used_objects, created_at) values ('x','x','x',1,1,0,0,'t')");
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(await db.getTenant("x"), null);
    assert.equal(await db.transaction(async () => "ok"), "ok");
  });
});

test("transactions run one at a time in submission order", async () => {
  await withDb(async (db) => {
    const order = [];
    const slow = db.transaction(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
    });
    const fast = db.transaction(async () => {
      order.push("second");
    });
    await Promise.all([slow, fast]);
    assert.deepEqual(order, ["first", "second"]);
  });
});

test("counts, projectUsage, isEmpty and dump reflect stored rows; close is idempotent", async () => {
  await withDb(async (db) => {
    assert.equal(await db.isEmpty(), true);
    await db.insertTenant(tenant("t1"));
    await insertObject(db, "a.txt");
    await db.query("update tenants set used_bytes = 3, used_objects = 1 where id = 't1'");
    assert.deepEqual(await db.counts(), { tenants: 1, buckets: 1, objects: 1, shares: 0, bytes: 3 });
    assert.deepEqual(await db.projectUsage(), { usedBytes: 3, usedObjects: 1 });
    assert.equal(await db.isEmpty(), false);
    const dump = await db.dump();
    assert.equal(dump.tenants.length, 1);
    assert.equal(dump.objects[0].size_bytes, 3);
    assert.deepEqual(dump.versions, []);
    await db.close();
    await db.close();
  });
});
