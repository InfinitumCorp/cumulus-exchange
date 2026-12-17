import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

test("the owner can list and revoke Cumulus ID invites", async (t) => {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  for (const [name, cid] of [["ada", "cid_ada"], ["bob", "cid_bob"], ["eve", "cid_eve"]]) {
    assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: `${name}-drive`, cid })).status, 201);
  }
  const [ada, bob, eve] = await Promise.all(
    ["cid_ada", "cid_bob", "cid_eve"].map((cid) => tokenFor(fx.keys.privateKey, cid, ["drive.read", "drive.write"])),
  );
  const headers = (token, purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const parity = async (token, body, purpose = "drive.write") => {
    const res = await call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...headers(token, purpose), "content-type": "application/json" },
      body: Buffer.from(JSON.stringify(body)),
    });
    return { status: res.status, body: JSON.parse(res.body.toString("utf8")) };
  };
  const read = async (token) =>
    (await call(fx.port, { method: "GET", path: "/v1/objects/drive/a.txt", headers: headers(token, "drive.read") })).status;

  const put = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { ...headers(ada, "drive.write"), "content-type": "text/plain" },
    body: Buffer.from("payload"),
  });
  assert.equal(put.status, 200);
  const invite = (cid) => parity(ada, { op: "invite", bucket: "drive", key: "a.txt", cid, role: "viewer" });
  const first = await invite("cid_bob");
  assert.equal(first.status, 201);
  const again = await parity(ada, { op: "invite", bucket: "drive", key: "a.txt", cid: "cid_bob", role: "editor" });
  assert.deepEqual([again.status, again.body.id, again.body.role], [201, first.body.id, "editor"]);
  assert.equal((await invite("cid_eve")).status, 201);
  const once = (await parity(bob, { op: "shared" })).body.grants;
  assert.deepEqual(once.map((grant) => [grant.id, grant.role]), [[first.body.id, "editor"]]);
  // A second row, as stored before repeat invites were merged: revoking must take both.
  await fx.app.drive.db.query(
    `insert into grants (id, tenant_id, bucket, object_key, grantee_cid, role, created_at, revoked_at)
     select $1, tenant_id, bucket, object_key, grantee_cid, role, created_at, revoked_at from grants where id = $2`,
    ["gr_00000000000000aa", first.body.id],
  );
  const listed = await call(fx.port, { method: "GET", path: "/v1/parity?op=grants", headers: headers(ada, "drive.read") });
  assert.equal(JSON.parse(listed.body.toString("utf8")).grants.length, 3);
  assert.deepEqual((await parity(bob, { op: "grants" })).body.grants, [], "a grantee does not list the owner's invites");

  const { id } = first.body;
  assert.equal((await parity(ada, { op: "revoke-invite", id }, "drive.read")).status, 403);
  assert.equal((await parity(bob, { op: "revoke-invite", id })).status, 404);
  assert.equal((await parity(ada, { op: "revoke-invite", id: ["x"] })).status, 404);
  assert.equal(await read(bob), 200);

  assert.equal((await parity(ada, { op: "revoke-invite", id })).status, 200);
  assert.equal(await read(bob), 404, "a duplicate invite must not keep the access");
  assert.equal(await read(eve), 200, "other people keep theirs");
  assert.deepEqual((await parity(bob, { op: "shared" })).body.grants, []);
  assert.deepEqual((await parity(ada, { op: "grants" })).body.grants.map((grant) => grant.grantee_cid), ["cid_eve"]);
});

test("a grant id reads the shared file, never the caller's own file under the same key", async (t) => {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  for (const [name, cid] of [["ada", "cid_ada"], ["bob", "cid_bob"], ["eve", "cid_eve"]]) {
    assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: `${name}-drive`, cid })).status, 201);
  }
  const [ada, bob, eve] = await Promise.all(
    ["cid_ada", "cid_bob", "cid_eve"].map((cid) => tokenFor(fx.keys.privateKey, cid, ["drive.read", "drive.write"])),
  );
  const headers = (token, purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const put = async (token, text) =>
    (await call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/a.txt",
      headers: { ...headers(token, "drive.write"), "content-type": "text/plain" },
      body: Buffer.from(text),
    })).status;
  const get = async (token, query = "") => {
    const res = await call(fx.port, { method: "GET", path: `/v1/objects/drive/a.txt${query}`, headers: headers(token, "drive.read") });
    return [res.status, res.status === 200 ? res.body.toString("utf8") : ""];
  };
  const parity = async (token, body) => {
    const res = await call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...headers(token, "drive.write"), "content-type": "application/json" },
      body: Buffer.from(JSON.stringify(body)),
    });
    return JSON.parse(res.body.toString("utf8"));
  };
  assert.equal(await put(ada, "from ada"), 200);
  assert.equal(await put(bob, "from bob"), 200);
  const { id } = await parity(ada, { op: "invite", bucket: "drive", key: "a.txt", cid: "cid_bob", role: "viewer" });

  assert.deepEqual(await get(bob), [200, "from bob"]);
  assert.deepEqual(await get(bob, `?grant=${id}`), [200, "from ada"]);
  assert.deepEqual(await get(eve, `?grant=${id}`), [404, ""], "someone else's invite reads nothing");
  assert.deepEqual(await get(bob, "?grant=gr_nope"), [404, ""]);
  assert.deepEqual(await get(bob, "?grant="), [404, ""], "an empty id does not fall back to the own file");

  await parity(ada, { op: "revoke-invite", id });
  assert.deepEqual(await get(bob, `?grant=${id}`), [404, ""]);
});
