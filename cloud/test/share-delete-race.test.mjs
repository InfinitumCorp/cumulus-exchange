import assert from "node:assert/strict";
import { test } from "node:test";
import { runParity } from "../src/parity.mjs";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// A share link or grant that outlives its file would open whatever is uploaded under the same key
// next, so creating one must not interleave with a delete of that file.

test("a delete racing a new share link or grant leaves neither behind", async (t) => {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  const created = await createTenant(fx.port, fx.bootstrapToken, { name: "zeta", cid: "cid_zeta" });
  assert.equal(created.status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_zeta", ["drive.read", "drive.write"]);
  const { drive } = fx.app;
  const tenant = await drive.db.getTenantByCid("cid_zeta");
  const creators = {
    shares: () => drive.createShare(tenant, "drive", "a.txt", 600),
    grants: () => runParity(drive, tenant, { op: "invite", bucket: "drive", key: "a.txt", cid: "cid_bob", role: "viewer" }),
  };

  // A networked database answers the file check late. Hold that answer back, both for a plain read
  // and for one inside a transaction, so the delete has all the time it needs to slip in.
  const late = async (result) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return result;
  };
  const getObject = drive.db.getObject.bind(drive.db);
  const transaction = drive.db.transaction.bind(drive.db);
  let holding = false;
  drive.db.getObject = async (...args) => (holding ? late(await getObject(...args)) : getObject(...args));
  drive.db.transaction = (fn) =>
    transaction((q) =>
      fn(async (sql, params) => {
        const rows = await q(sql, params);
        return holding && sql.startsWith("select trashed_at from objects") ? late(rows) : rows;
      }),
    );

  for (const [table, create] of Object.entries(creators)) {
    const put = await call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/a.txt",
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
      body: Buffer.from("payload"),
    });
    assert.equal(put.status, 200, put.body.toString("utf8"));
    holding = true;
    const creating = create();
    const deleting = drive.deleteObject(tenant, "drive", "a.txt");
    await Promise.all([creating, deleting]);
    holding = false;
    const rows = await drive.db.query(`select id from ${table} where tenant_id = $1`, [tenant.id]);
    assert.equal(rows.length, 0, `${table} row left for a deleted file`);
  }
});
