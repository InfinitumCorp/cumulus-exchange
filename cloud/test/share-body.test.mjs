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
