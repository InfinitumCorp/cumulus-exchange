import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../src/db.mjs";

// SQLite runs on one connection. A plain query issued by another request while a transaction was
// open (its body awaiting) ran inside that BEGIN, so the transaction's rollback silently undid it
// (a share download count, an activity row, a star).
test("a plain write during another request's transaction survives that transaction's rollback", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-sqlite-"));
  const db = await openDatabase({ sqlitePath: path.join(dir, "drive.sqlite") });
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tenant = (id) => ({ id, name: id, cid: `cid_${id}`, maxBytes: 1000, maxObjects: 10, createdAt: new Date().toISOString() });
  let release;
  const opened = new Promise((resolve) => {
    release = resolve;
  });
  const failing = db
    .transaction(async (q) => {
      await q(
        `insert into tenants (id, name, cid, max_bytes, max_objects, used_bytes, used_objects, created_at)
         values ($1, $2, $3, 1000, 10, 0, 0, $4)`,
        ["t_rolled", "t_rolled", "cid_t_rolled", new Date().toISOString()],
      );
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error("quota");
    })
    .catch((error) => error.message);
  await opened;
  await db.insertTenant(tenant("t_other"));
  assert.equal(await failing, "quota");
  assert.equal(await db.getTenant("t_rolled"), null);
  assert.equal((await db.getTenant("t_other"))?.id, "t_other", "the unrelated write must not be rolled back");
});
