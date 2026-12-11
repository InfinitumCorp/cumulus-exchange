import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

test("a share request with a non-string bucket or key is a 400, not a 500", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const put = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
    body: Buffer.from("one"),
  });
  assert.equal(put.status, 200, put.body.toString("utf8"));
  const share = (body) =>
    call(fx.port, {
      method: "POST",
      path: "/v1/shares",
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
      body: JSON.stringify({ ttlSeconds: 60, ...body }),
    });
  for (const body of [{ bucket: 12, key: "a.txt" }, { bucket: ["drive"], key: "a.txt" }, { bucket: "drive", key: ["a.txt"] }, { bucket: "drive", key: 7 }]) {
    const res = await share(body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status} ${res.body.toString("utf8")}`);
  }
  assert.equal((await share({ bucket: "drive", key: "a.txt" })).status, 201);
});

test("wrong share-password guesses are limited per link", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
    body: Buffer.from("one"),
  });
  const created = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "a.txt", ttlSeconds: 600, password: "right-one" }),
  });
  assert.equal(created.status, 201, created.body.toString("utf8"));
  const { url } = JSON.parse(created.body.toString("utf8"));
  const open = async (/** @type {string} */ pw) => (await call(fx.port, { path: `${url}&password=${encodeURIComponent(pw)}` })).status;
  assert.equal((await call(fx.port, { path: url })).status, 401);
  assert.equal(await open("right-one"), 200);
  for (let i = 0; i < 10; i++) assert.equal(await open(`wrong-${i}`), 401);
  assert.equal(await open("right-one"), 429);
});

test("a share download that fails to read gives its download back", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
    body: Buffer.from("one"),
  });
  const created = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "a.txt", ttlSeconds: 600, maxDownloads: 1 }),
  });
  assert.equal(created.status, 201, created.body.toString("utf8"));
  const { url, shareId } = JSON.parse(created.body.toString("utf8"));
  const { drive } = fx.app;
  // Hide the blob (storage outage / lost file): the read fails after the download was claimed.
  const original = drive.storage.get;
  drive.storage.get = async () => {
    throw new Error("disk unavailable");
  };
  const failed = await call(fx.port, { path: url });
  drive.storage.get = original;
  assert.ok(failed.status >= 500, `expected a server error, got ${failed.status}`);
  const [share] = await drive.db.query("select download_count from shares where id = $1", [shareId]);
  assert.equal(Number(share?.download_count), 0, "the failed read must not spend the only download");
  const ok = await call(fx.port, { path: url });
  assert.equal(ok.status, 200, ok.body.toString("utf8"));
  assert.equal(ok.body.toString("utf8"), "one");
});
