import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// restore-version reads the live file and the kept version, then swaps them. Both reads must belong
// to the swap: a request that lands in between must not leave a version pointing at a deleted or live blob.

async function setup(t) {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "eta", cid: "cid_eta" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_eta", ["drive.read", "drive.write", "drive.share"]);
  const headers = (purpose, extra = {}) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose, ...extra });
  const path = "/v1/objects/drive/r.txt";
  const put = async (body, keep = false) => {
    const res = await call(fx.port, { method: "PUT", path, headers: headers("drive.write", { "content-type": "text/plain", ...(keep ? { "x-cumulus-keep-version": "1" } : {}) }), body: Buffer.from(body) });
    assert.equal(res.status, 200, res.body.toString("utf8"));
  };
  const restore = (versionId) =>
    call(fx.port, { method: "POST", path: "/v1/parity", headers: headers("drive.write", { "content-type": "application/json" }), body: JSON.stringify({ op: "restore-version", bucket: "drive", key: "r.txt", versionId }) });
  const versions = async () =>
    JSON.parse((await call(fx.port, { path: "/v1/parity?op=versions&bucket=drive&key=r.txt", headers: headers("drive.read") })).body.toString("utf8")).versions;
  const read = async () => {
    const res = await call(fx.port, { path, headers: headers("drive.read") });
    assert.equal(res.status, 200, res.body.toString("utf8"));
    return res.body.toString("utf8");
  };
  const used = async () => JSON.parse((await call(fx.port, { path: "/v1/usage", headers: headers("drive.read") })).body.toString("utf8")).usedBytes;
  return { fx, put, restore, versions, read, used };
}

test("concurrent restores of one version apply it once", async (t) => {
  const { put, restore, versions, read, used } = await setup(t);
  await put("first");
  await put("second!", true);
  const [v1] = await versions();
  const results = await Promise.all(Array.from({ length: 6 }, () => restore(v1.id)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 404, 404, 404, 404, 404]);
  assert.equal(await read(), "first");
  const kept = await versions();
  assert.equal(kept.length, 1, "the replaced file is kept exactly once");
  assert.equal(await used(), "first".length + "second!".length);
  assert.equal((await restore(kept[0].id)).status, 200);
  assert.equal(await read(), "second!");
});

test("an overwrite that lands as a restore starts is kept as a version, not lost", async (t) => {
  const { fx, put, restore, versions, read } = await setup(t);
  await put("first");
  await put("second", true);
  const [v1] = await versions();
  const db = fx.app.drive.db;
  const transaction = db.transaction;
  let landed = false;
  db.transaction = async (fn) => {
    db.transaction = transaction;
    await put("third");
    landed = true;
    return transaction(fn);
  };
  assert.equal((await restore(v1.id)).status, 200);
  assert.equal(landed, true, "the overwrite landed mid-restore");
  assert.equal(await read(), "first");
  const kept = await versions();
  assert.equal(kept.length, 1);
  assert.equal((await restore(kept[0].id)).status, 200);
  assert.equal(await read(), "third");
});
