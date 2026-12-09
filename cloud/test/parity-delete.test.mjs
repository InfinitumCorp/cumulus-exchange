import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// Regressions on the Node cloud plane: restore-version must not leave two rows on one blob, and
// delete must release kept versions (bytes and blobs) and drop grants on that key.
test("cloud plane delete and restore-version keep blobs, quota and grants consistent", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  const betaCid = "cid_11111111-2222-4333-8444-555555555555";
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "beta", cid: betaCid })).status, 201);
  const tokenA = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const tokenB = await tokenFor(fx.keys.privateKey, betaCid, ["drive.read", "drive.write", "drive.share"]);
  const writeA = { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.write" };
  const readA = { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" };
  const path = "/v1/objects/drive/k.txt";
  const put = (body, keep = false) =>
    call(fx.port, { method: "PUT", path, headers: { ...writeA, "content-type": "text/plain", ...(keep ? { "x-cumulus-keep-version": "1" } : {}) }, body: Buffer.from(body) });
  const parity = (body) => call(fx.port, { method: "POST", path: "/v1/parity", headers: { ...writeA, "content-type": "application/json" }, body: JSON.stringify(body) });
  const versions = async () =>
    JSON.parse((await call(fx.port, { path: "/v1/parity?op=versions&bucket=drive&key=k.txt", headers: readA })).body.toString("utf8")).versions;
  const used = async () => JSON.parse((await call(fx.port, { path: "/v1/usage", headers: readA })).body.toString("utf8")).usedBytes;

  const baseline = await used();
  assert.equal((await put("one")).status, 200);
  assert.equal((await put("two", true)).status, 200);
  const [v1] = await versions();
  assert.equal((await parity({ op: "restore-version", bucket: "drive", key: "k.txt", versionId: v1.id })).status, 200);
  assert.equal((await versions()).length, 1, "the restored version row is consumed");
  // A plain overwrite deletes the live blob; every remaining version must still be restorable.
  assert.equal((await put("three")).status, 200);
  for (const v of await versions()) {
    assert.equal((await parity({ op: "restore-version", bucket: "drive", key: "k.txt", versionId: v.id })).status, 200);
    const read = await call(fx.port, { path, headers: readA });
    assert.equal(read.status, 200, read.body.toString("utf8"));
  }

  // Grant B, delete, re-upload under the same key: B must not reach the new file.
  assert.equal((await parity({ op: "invite", bucket: "drive", key: "k.txt", cid: betaCid, role: "viewer" })).status, 201);
  const readB = () => call(fx.port, { path, headers: { authorization: `Bearer ${tokenB}`, "x-cumulus-purpose": "drive.read" } });
  assert.equal((await readB()).status, 200);
  assert.equal((await call(fx.port, { method: "DELETE", path, headers: writeA })).status, 204);
  assert.equal(await used(), baseline, "delete releases the live object and its kept versions");
  assert.equal((await put("new owner data")).status, 200);
  assert.equal((await readB()).status, 404);
});

test("cloud plane serves stored HTML/SVG as a download, never inline", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const upload = (key, type, body) =>
    call(fx.port, { method: "PUT", path: `/v1/objects/drive/${key}`, headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": type }, body: Buffer.from(body) });
  const read = (key) => call(fx.port, { path: `/v1/objects/drive/${key}`, headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" } });
  assert.equal((await upload("x.html", "text/html", "<script>alert(1)</script>")).status, 200);
  assert.equal((await upload("x.svg", "image/svg+xml", "<svg onload=alert(1)/>")).status, 200);
  assert.equal((await upload("x.txt", "text/plain", "hello")).status, 200);
  for (const key of ["x.html", "x.svg"]) {
    const res = await read(key);
    assert.equal(res.headers["content-disposition"], "attachment", key);
    assert.equal(res.headers["x-content-type-options"], "nosniff", key);
  }
  const text = await read("x.txt");
  assert.equal(text.headers["content-disposition"], undefined);
  assert.equal(text.headers["x-content-type-options"], "nosniff");
  // Share links get the same treatment.
  const share = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "x.html", ttlSeconds: 60 }),
  });
  assert.equal(share.status, 201, share.body.toString("utf8"));
  const shared = await call(fx.port, { path: JSON.parse(share.body.toString("utf8")).url });
  assert.equal(shared.status, 200);
  assert.equal(shared.headers["content-disposition"], "attachment");
});
