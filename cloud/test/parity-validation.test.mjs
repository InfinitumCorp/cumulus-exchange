import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// The Node parity route answers per-file operations like the hosted Drive function does.
test("parity file operations reject bad names and missing files like the hosted function", async (t) => {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "ada-drive", cid: "cid_ada" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_ada", ["drive.read", "drive.write"]);
  const headers = (purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const answer = (res) => [res.status, JSON.parse(res.body.toString("utf8")).error?.code];
  const get = async (query) =>
    answer(await call(fx.port, { method: "GET", path: `/v1/parity?${query}`, headers: headers("drive.read") }));
  const post = async (body) =>
    answer(
      await call(fx.port, {
        method: "POST",
        path: "/v1/parity",
        headers: { ...headers("drive.write"), "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(body)),
      }),
    );

  assert.deepEqual(await get("op=versions&bucket=drive&key=gone.txt"), [404, "NoSuchKey"]);
  assert.deepEqual(await post({ op: "versions", bucket: "drive", key: "gone.txt" }), [404, "NoSuchKey"]);
  const restore = { op: "restore-version", bucket: "drive", key: "gone.txt" };
  assert.deepEqual(await post({ ...restore, versionId: "ver_0011223344556677" }), [404, "NoSuchKey"]);

  assert.deepEqual(await get("op=versions&key=a.txt"), [400, "InvalidBucketName"]);
  assert.deepEqual(await get("op=versions&bucket=drive"), [400, "InvalidObjectName"]);
  for (const op of ["trash", "restore", "star", "versions", "restore-version", "invite"]) {
    assert.deepEqual(await post({ op }), [400, "InvalidBucketName"], op);
    assert.deepEqual(await post({ op, bucket: "drive" }), [400, "InvalidObjectName"], op);
    assert.deepEqual(await post({ op, bucket: "drive", key: "../a.txt" }), [400, "InvalidObjectName"], op);
    assert.deepEqual(await post({ op, bucket: "drive", key: ["a.txt"] }), [400, "InvalidObjectName"], op);
  }

  const put = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { ...headers("drive.write"), "content-type": "text/plain" },
    body: Buffer.from("payload"),
  });
  assert.equal(put.status, 200);
  assert.deepEqual(await get("op=versions&bucket=drive&key=a.txt"), [200, undefined]);
  for (const versionId of [undefined, 7, ["ver_0011223344556677"], "nope"]) {
    assert.deepEqual(await post({ ...restore, key: "a.txt", versionId }), [400, "NoSuchVersion"], String(versionId));
  }
});
