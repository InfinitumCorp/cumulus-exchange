import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

async function setup(t) {
  const f = await fixture(t);
  await createTenant(f.port, f.bootstrapToken, { name: "dots", cid: "cid_dots" });
  const token = await tokenFor(f.keys.privateKey, "cid_dots", ["drive.read", "drive.write", "drive.share"]);
  const headers = (purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  return { f, headers };
}

test("file names with consecutive dots can be uploaded, read, shared and deleted", async (t) => {
  const { f, headers } = await setup(t);
  for (const name of ["report..v2.txt", "wait....txt", "..hidden", "notes.."]) {
    const path = `/v1/objects/docs/${encodeURIComponent(name)}`;
    const put = await call(f.port, { method: "PUT", path, headers: headers("drive.write"), body: Buffer.from(name) });
    assert.equal(put.status, 200, `put ${name}`);
    const got = await call(f.port, { path, headers: headers("drive.read") });
    assert.equal(got.body.toString("utf8"), name, `get ${name}`);
    const gone = await call(f.port, { method: "DELETE", path, headers: headers("drive.write") });
    assert.equal(gone.status, 204, `delete ${name}`);
  }
  // A share password travels in the query string; its dots are not a path.
  await call(f.port, { method: "PUT", path: "/v1/objects/docs/a.txt", headers: headers("drive.write"), body: Buffer.from("a") });
  const created = await call(f.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { ...headers("drive.share"), "content-type": "application/json" },
    body: JSON.stringify({ bucket: "docs", key: "a.txt", ttlSeconds: 60, password: "se..cret" }),
  });
  assert.equal(created.status, 201);
  const share = new URL(JSON.parse(created.body).url);
  const opened = await call(f.port, { path: `${share.pathname}${share.search}&password=se..cret` });
  assert.equal(opened.status, 200);
});

// The URL parser resolves these silently, so each would reach a different object than the one named.
test("dot segments are refused however they are spelled", async (t) => {
  const { f, headers } = await setup(t);
  for (const key of [".", "..", "a/./b", "a/../b", "a/.%2e/b", "a/%2E./b", "a/%2e/b", "a/%2E%2e/b", "a%2F..%2Fb", "a\\..\\b", "a%5C..%5Cb"]) {
    const put = await call(f.port, {
      method: "PUT",
      path: `/v1/objects/docs/${key}`,
      headers: headers("drive.write"),
      body: Buffer.from("x"),
    });
    assert.equal(put.status, 400, key);
    assert.equal(JSON.parse(put.body).error.code, "InvalidObjectName", key);
  }
  const list = await call(f.port, { path: "/v1/objects/docs", headers: headers("drive.read") });
  assert.deepEqual(JSON.parse(list.body).objects, []);
});
