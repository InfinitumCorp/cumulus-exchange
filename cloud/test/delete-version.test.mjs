import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// A file keeps at most 20 versions. Its owner removes one to free the slot and its bytes.

async function setup(t) {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  const owner = async (name) => {
    assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name, cid: `cid_${name}` })).status, 201);
    const token = await tokenFor(fx.keys.privateKey, `cid_${name}`, ["drive.read", "drive.write", "drive.share"]);
    return (purpose, extra = {}) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose, ...extra });
  };
  const headers = await owner("iota");
  const other = await owner("kappa");
  const path = "/v1/objects/drive/v.txt";
  const put = (body) =>
    call(fx.port, { method: "PUT", path, headers: headers("drive.write", { "content-type": "text/plain", "x-cumulus-keep-version": "1" }), body: Buffer.from(body) });
  const parity = (body, as = headers, purpose = "drive.write") =>
    call(fx.port, { method: "POST", path: "/v1/parity", headers: as(purpose, { "content-type": "application/json" }), body: JSON.stringify({ bucket: "drive", key: "v.txt", ...body }) });
  const versions = async () =>
    JSON.parse((await call(fx.port, { path: "/v1/parity?op=versions&bucket=drive&key=v.txt", headers: headers("drive.read") })).body.toString("utf8")).versions;
  const used = async () => JSON.parse((await call(fx.port, { path: "/v1/usage", headers: headers("drive.read") })).body.toString("utf8")).usedBytes;
  const blobs = async () => (await fx.app.drive.db.query("select blob_id, tenant_id from versions", []));
  return { fx, headers, other, path, put, parity, versions, used, blobs };
}

test("deleting a version frees its slot, bytes and blob", async (t) => {
  const { fx, headers, path, put, parity, versions, used, blobs } = await setup(t);
  for (let n = 0; n <= 20; n++) assert.equal((await put(`v${n}`)).status, 200);
  assert.equal((await put("over")).status, 409, "history is full");
  const before = await used();
  const oldest = (await blobs())[0];
  const row = (await fx.app.drive.db.query("select id, size_bytes from versions where blob_id = $1", [oldest.blob_id]))[0];

  const removed = await parity({ op: "delete-version", versionId: row.id });
  assert.equal(removed.status, 200, removed.body.toString("utf8"));
  assert.equal(await used(), before - Number(row.size_bytes));
  assert.equal((await versions()).length, 19);
  await assert.rejects(fx.app.drive.storage.get(oldest.tenant_id, oldest.blob_id), { code: "ENOENT" });
  assert.equal((await parity({ op: "delete-version", versionId: row.id })).status, 404);

  assert.equal((await put("over")).status, 200, "the freed slot takes a new version");
  const live = await call(fx.port, { path, headers: headers("drive.read") });
  assert.equal(live.body.toString("utf8"), "over");
});

test("only the owner, with a write purpose, removes a version, and never the live bytes", async (t) => {
  const { fx, headers, other, path, put, parity, versions, used } = await setup(t);
  await put("first");
  await put("second");
  const [kept] = await versions();

  assert.equal((await parity({ op: "delete-version", versionId: kept.id }, other)).status, 404);
  assert.equal((await parity({ op: "delete-version", versionId: kept.id }, headers, "drive.read")).status, 403);
  assert.equal((await parity({ op: "delete-version", versionId: "nope" })).status, 400);

  // A version row that points at the live bytes must not take them with it.
  await fx.app.drive.db.query(
    `insert into versions (id, tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at)
     select 'ver_00000000000000aa', tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at from objects`,
    [],
  );
  const inUse = await parity({ op: "delete-version", versionId: "ver_00000000000000aa" });
  assert.equal(inUse.status, 409, inUse.body.toString("utf8"));
  assert.equal((await call(fx.port, { path, headers: headers("drive.read") })).body.toString("utf8"), "second");
  assert.equal((await versions()).length, 2);
  assert.equal(await used(), "first".length + "second".length);
});
