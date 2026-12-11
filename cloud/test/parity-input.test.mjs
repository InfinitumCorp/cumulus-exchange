import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// runParity used bucket/key/versionId as sent; a JSON array or object reached the SQLite binder
// ("Unknown named parameter '0'") and the client got 500 InternalError instead of 400.
test("parity operations refuse a non-string bucket, key or versionId with 400", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const parity = (body) =>
    call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const body of [
    { op: "trash", bucket: ["drive"], key: "a.txt" },
    { op: "star", bucket: "drive", key: { a: 1 }, starred: true },
    { op: "versions", bucket: "drive", key: ["a"] },
    { op: "invite", bucket: "drive", key: ["a"], cid: "cid_beta", role: "viewer" },
    { op: "restore-version", bucket: "drive", key: "a.txt", versionId: ["ver_0"] },
  ]) {
    const res = await parity(body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status} ${res.body.toString("utf8")}`);
  }
  // A well-formed request for a missing file is still a 404.
  assert.equal((await parity({ op: "trash", bucket: "drive", key: "missing.txt" })).status, 404);
});
