import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// The row is read before the blob: an overwrite, delete or trash landing in between must not turn a
// download of a live file into a 500, or serve a grantee a file its owner just put in the trash.

async function setup(t) {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  const people = {};
  for (const [name, cid] of [["ada", "cid_ada"], ["bob", "cid_bob"]]) {
    assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name, cid })).status, 201);
    people[name] = await tokenFor(fx.keys.privateKey, cid, ["drive.read", "drive.write", "drive.share"]);
  }
  const send = (who, method, path, purpose, body, type = "application/json") =>
    call(fx.port, {
      method,
      path,
      headers: { authorization: `Bearer ${people[who]}`, "x-cumulus-purpose": purpose, "content-type": type },
      body,
    });
  const object = "/v1/objects/drive/moving.txt";
  const put = async (text) => {
    const res = await send("ada", "PUT", object, "drive.write", Buffer.from(text), "text/plain");
    assert.equal(res.status, 200, res.body.toString("utf8"));
  };
  await put("v0");
  const invite = await send("ada", "POST", "/v1/parity", "drive.write", JSON.stringify({ op: "invite", bucket: "drive", key: "moving.txt", cid: "cid_bob", role: "viewer" }));
  assert.equal(invite.status, 201, invite.body.toString("utf8"));
  const made = await send("ada", "POST", "/v1/shares", "drive.share", JSON.stringify({ bucket: "drive", key: "moving.txt", ttlSeconds: 600 }));
  assert.equal(made.status, 201, made.body.toString("utf8"));
  const { url, shareId } = JSON.parse(made.body.toString("utf8"));
  const readers = {
    owner: () => send("ada", "GET", object, "drive.read"),
    grantee: () => send("bob", "GET", object, "drive.read"),
    link: () => call(fx.port, { path: url }),
  };
  /** Runs `change` once, after the server has read the row and before it reads the blob. */
  const during = (change) => {
    const storage = fx.app.drive.storage;
    const get = storage.get;
    storage.get = async (tenantId, blobId) => {
      storage.get = get;
      await change();
      return get.call(storage, tenantId, blobId);
    };
  };
  return { fx, send, put, object, readers, during, shareId };
}

test("a download racing an overwrite serves the new bytes instead of failing", async (t) => {
  const { fx, put, readers, during, shareId } = await setup(t);
  let version = 0;
  for (const [name, read] of Object.entries(readers)) {
    const next = `v${++version}`;
    during(() => put(next));
    const res = await read();
    assert.equal(res.status, 200, `${name}: ${res.body.toString("utf8")}`);
    assert.equal(res.body.toString("utf8"), next, name);
  }
  const rows = await fx.app.drive.db.query("select download_count from shares where id = $1", [shareId]);
  assert.equal(Number(rows[0].download_count), 1);
});

test("a download racing a delete is a 404 for every reader", async (t) => {
  const { send, put, object, readers, during } = await setup(t);
  for (const name of ["owner", "link"]) {
    await put("back");
    const made = name === "link" ? await send("ada", "POST", "/v1/shares", "drive.share", JSON.stringify({ bucket: "drive", key: "moving.txt", ttlSeconds: 600 })) : null;
    during(async () => {
      assert.equal((await send("ada", "DELETE", object, "drive.write")).status, 204);
    });
    const res = made ? await send("ada", "GET", JSON.parse(made.body.toString("utf8")).url.replace(/^https?:\/\/[^/]+/, ""), "drive.read") : await readers.owner();
    assert.equal(res.status, 404, `${name}: ${res.body.toString("utf8")}`);
  }
});

test("a storage failure on an unchanged file is still reported, not retried away", async (t) => {
  const { readers, during } = await setup(t);
  during(async () => {
    throw new Error("disk gone");
  });
  assert.equal((await readers.owner()).status, 500);
  assert.equal((await readers.owner()).status, 200);
});

test("a grantee's retry does not serve a file overwritten and then trashed mid-request", async (t) => {
  const { fx, send, put, readers, during } = await setup(t);
  during(async () => {
    await put("v1");
    const res = await send("ada", "POST", "/v1/parity", "drive.write", JSON.stringify({ op: "trash", bucket: "drive", key: "moving.txt" }));
    assert.equal(res.status, 200, res.body.toString("utf8"));
  });
  const res = await readers.grantee();
  assert.equal(res.status, 404, res.body.toString("utf8"));
});

test("a link whose file is trashed after the claim is a 404, not a 500, on the unwrapped database", async (t) => {
  const { fx, readers, shareId } = await setup(t);
  const db = fx.app.drive.db;
  const getObject = db.getObject;
  let reads = 0;
  db.getObject = async (tenantId, bucket, key) => {
    // The first read is the check before the claim; trash just before the read that follows it.
    if (++reads === 2) {
      db.getObject = getObject;
      await db.query("update objects set trashed_at = $2 where tenant_id = $1", [tenantId, new Date().toISOString()]);
    }
    return getObject.call(db, tenantId, bucket, key);
  };
  const res = await readers.link();
  assert.equal(res.status, 404, res.body.toString("utf8"));
  const rows = await db.query("select download_count from shares where id = $1", [shareId]);
  assert.equal(Number(rows[0].download_count), 0, "nothing was served, so the claim is given back");
});
