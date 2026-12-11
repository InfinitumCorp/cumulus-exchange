import assert from "node:assert/strict";
import { test } from "node:test";
import { runParity } from "../src/parity.mjs";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// restore-version used to read the version and the live object before taking the transaction lock.
// A delete (or an overwrite) landing in that gap left a version row pointing at a deleted blob,
// for a key with no object, and the restore still answered 200.
test("restore-version re-reads under the lock, so a delete in between leaves no orphan version", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const put = (body, keep) =>
    call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/a.txt",
      headers: {
        authorization: `Bearer ${token}`,
        "x-cumulus-purpose": "drive.write",
        "content-type": "text/plain",
        ...(keep ? { "x-cumulus-keep-version": "1" } : {}),
      },
      body: Buffer.from(body),
    });
  assert.equal((await put("one")).status, 200);
  assert.equal((await put("two", true)).status, 200);

  const { drive } = fx.app;
  const tenant = await drive.db.getTenantByCid("cid_alpha");
  const [version] = await drive.db.query("select id from versions where tenant_id = $1", [tenant.id]);
  let deleted = false;
  const racing = {
    ...drive,
    db: {
      ...drive.db,
      async getObject(...args) {
        const row = await drive.db.getObject(...args);
        if (!deleted) {
          deleted = true;
          await drive.deleteObject(tenant, "drive", "a.txt");
        }
        return row;
      },
    },
  };
  const outcome = await runParity(racing, tenant, { op: "restore-version", bucket: "drive", key: "a.txt", versionId: version.id })
    .then((result) => result.status)
    .catch((error) => error.status);
  if (!deleted) await drive.deleteObject(tenant, "drive", "a.txt");
  assert.equal(outcome === 200 || outcome === 404, true, `unexpected status ${outcome}`);
  const left = await drive.db.query("select id from versions where tenant_id = $1", [tenant.id]);
  assert.deepEqual(left, [], "no version row may outlive its deleted object");
  const fresh = await drive.db.getTenant(tenant.id);
  assert.equal(Number(fresh.used_bytes), 0);
});
