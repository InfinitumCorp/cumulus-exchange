import assert from "node:assert/strict";
import { test } from "node:test";
import { call, fixture, tokenFor } from "./helpers.mjs";

const NO_STORE = "private, no-store";

// A stored copy of a decrypted file or a signed link would outlive a revoke, a delete, the
// download limit or sign-out.
test("file bytes, share links and Drive JSON are never cacheable", async (t) => {
  const f = await fixture(t);
  const made = await call(f.port, {
    method: "POST",
    path: "/v1/tenants",
    headers: { authorization: `Bearer ${f.bootstrapToken}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "alpha", cid: "cid_alpha" }),
  });
  assert.equal(made.status, 201);
  const token = await tokenFor(f.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const as = (purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const path = "/v1/objects/drive/secret.txt";
  const put = await call(f.port, { method: "PUT", path, headers: { ...as("drive.write"), "content-type": "text/plain" }, body: "private" });
  assert.equal(put.status, 200);
  const share = await call(f.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { ...as("drive.share"), "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "secret.txt", ttlSeconds: 60 }),
  });
  assert.equal(share.status, 201);
  const read = await call(f.port, { path, headers: as("drive.read") });
  const list = await call(f.port, { path: "/v1/objects/drive", headers: as("drive.read") });
  const shared = await call(f.port, { path: JSON.parse(share.body.toString("utf8")).url });
  const refused = await call(f.port, { path });
  for (const [name, answer, status] of [["read", read, 200], ["share", share, 201], ["list", list, 200], ["shared", shared, 200], ["refused", refused, 401]]) {
    assert.equal(answer.status, status, name);
    assert.equal(answer.headers["cache-control"], NO_STORE, name);
  }
});
