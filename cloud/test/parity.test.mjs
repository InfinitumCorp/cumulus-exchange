import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

test("cloud plane trash, versions, password shares, grants, and deferred security", async (t) => {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  const alpha = await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" });
  const betaCid = "cid_11111111-2222-4333-8444-555555555555";
  const beta = await createTenant(fx.port, fx.bootstrapToken, { name: "beta", cid: betaCid });
  assert.equal(alpha.status, 201);
  assert.equal(beta.status, 201);
  const tokenA = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const tokenB = await tokenFor(fx.keys.privateKey, betaCid, ["drive.read", "drive.write", "drive.share"]);
  const headersA = { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.write" };

  const first = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/notes/a.txt",
    headers: { ...headersA, "content-type": "text/plain", "x-cumulus-preview-class": "text" },
    body: Buffer.from("one"),
  });
  assert.equal(first.status, 200, first.body.toString("utf8"));
  const second = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/notes/a.txt",
    headers: { ...headersA, "content-type": "text/plain", "x-cumulus-keep-version": "1" },
    body: Buffer.from("two"),
  });
  assert.equal(second.status, 200, second.body.toString("utf8"));
  const versions = await call(fx.port, {
    path: "/v1/parity?op=versions&bucket=drive&key=notes/a.txt",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(versions.status, 200, versions.body.toString("utf8"));
  const history = JSON.parse(versions.body.toString("utf8")).versions;
  assert.equal(history.length, 1);
  const current = await call(fx.port, {
    path: "/v1/objects/drive/notes/a.txt",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(current.body.toString("utf8"), "two");
  const restored = await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { ...headersA, "content-type": "application/json", "x-cumulus-purpose": "drive.write" },
    body: JSON.stringify({ op: "restore-version", bucket: "drive", key: "notes/a.txt", versionId: history[0].id }),
  });
  assert.equal(restored.status, 200, restored.body.toString("utf8"));
  const again = await call(fx.port, {
    path: "/v1/objects/drive/notes/a.txt",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(again.body.toString("utf8"), "one");

  const trashed = await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { ...headersA, "content-type": "application/json" },
    body: JSON.stringify({ op: "trash", bucket: "drive", key: "notes/a.txt" }),
  });
  assert.equal(trashed.status, 200);
  const hidden = await call(fx.port, {
    path: "/v1/objects/drive",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(JSON.parse(hidden.body.toString("utf8")).objects.some((item) => item.object_key === "notes/a.txt"), false);
  const trash = await call(fx.port, {
    path: "/v1/objects/drive?view=trash",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(JSON.parse(trash.body.toString("utf8")).objects.some((item) => item.object_key === "notes/a.txt"), true);

  await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { ...headersA, "content-type": "application/json" },
    body: JSON.stringify({ op: "restore", bucket: "drive", key: "notes/a.txt" }),
  });
  const share = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "notes/a.txt", ttlSeconds: 60, password: "share-secret", maxDownloads: 1 }),
  });
  assert.equal(share.status, 201, share.body.toString("utf8"));
  const link = JSON.parse(share.body.toString("utf8"));
  assert.equal(link.hasPassword, true);
  const locked = await call(fx.port, { path: link.url });
  assert.equal(locked.status, 401);
  const opened = await call(fx.port, { path: `${link.url}&password=share-secret` });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.toString("utf8"), "one");
  const limited = await call(fx.port, { path: `${link.url}&password=share-secret` });
  assert.equal(limited.status, 403);

  // A trashed file stops serving its links (without using up a download); restoring brings them back.
  const parity = (op) =>
    call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...headersA, "content-type": "application/json" },
      body: JSON.stringify({ op, bucket: "drive", key: "notes/a.txt" }),
    });
  const twiceShare = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "notes/a.txt", ttlSeconds: 60, maxDownloads: 2 }),
  });
  assert.equal(twiceShare.status, 201, twiceShare.body.toString("utf8"));
  const twice = JSON.parse(twiceShare.body.toString("utf8"));
  assert.equal((await parity("trash")).status, 200);
  const whileTrashed = await call(fx.port, { path: twice.url });
  assert.equal(whileTrashed.status, 404);
  assert.equal(whileTrashed.body.toString("utf8").includes("one"), false);
  // While it is in the trash, no new link or invite can be made for it.
  const shareWhileTrashed = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "notes/a.txt", ttlSeconds: 60 }),
  });
  assert.equal(shareWhileTrashed.status, 404, shareWhileTrashed.body.toString("utf8"));
  const inviteWhileTrashed = await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { ...headersA, "content-type": "application/json" },
    body: JSON.stringify({ op: "invite", bucket: "drive", key: "notes/a.txt", cid: betaCid, role: "viewer" }),
  });
  assert.equal(inviteWhileTrashed.status, 404, inviteWhileTrashed.body.toString("utf8"));
  assert.equal((await parity("restore")).status, 200);
  // Concurrent downloads cannot overrun the limit of 2.
  const burst = await Promise.all(Array.from({ length: 6 }, () => call(fx.port, { path: twice.url })));
  assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 403, 403, 403, 403]);

  const invite = await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { ...headersA, "content-type": "application/json" },
    body: JSON.stringify({ op: "invite", bucket: "drive", key: "notes/a.txt", cid: betaCid, role: "viewer" }),
  });
  assert.equal(invite.status, 201, invite.body.toString("utf8"));
  const shared = await call(fx.port, {
    path: "/v1/objects/drive/notes/a.txt",
    headers: { authorization: `Bearer ${tokenB}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(shared.status, 200);
  assert.equal(shared.body.toString("utf8"), "one");
  // While the owner has it in the trash, the grantee cannot read it.
  const readAsB = () =>
    call(fx.port, {
      path: "/v1/objects/drive/notes/a.txt",
      headers: { authorization: `Bearer ${tokenB}`, "x-cumulus-purpose": "drive.read" },
    });
  assert.equal((await parity("trash")).status, 200);
  const hiddenFromB = await readAsB();
  assert.equal(hiddenFromB.status, 404);
  assert.equal(hiddenFromB.body.toString("utf8").includes("one"), false);
  // "Shared with me" does not list (or name) the file while it is in the owner's trash.
  const sharedWithB = async () =>
    JSON.parse(
      (
        await call(fx.port, {
          path: "/v1/parity?op=shared",
          headers: { authorization: `Bearer ${tokenB}`, "x-cumulus-purpose": "drive.read" },
        })
      ).body.toString("utf8"),
    ).grants.map((g) => g.object_key);
  assert.deepEqual(await sharedWithB(), []);
  assert.equal((await parity("restore")).status, 200);
  assert.equal((await readAsB()).status, 200);
  assert.deepEqual(await sharedWithB(), ["notes/a.txt"]);
  const security = await call(fx.port, {
    path: "/v1/parity?op=security",
    headers: { authorization: `Bearer ${tokenA}`, "x-cumulus-purpose": "drive.read" },
  });
  const report = JSON.parse(security.body.toString("utf8"));
  assert.equal(report.twoFactor, "deferred");
  assert.equal(report.authority, "id.cumuluscloud.app");
  assert.equal(report.sync, "deferred");
  assert.equal(report.mail, "deferred");
});

test("a GET to /v1/parity only reads: drive.read cannot trash, star, invite or restore a version", async (t) => {
  const fx = await fixture(t);
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const writer = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const reader = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read"]);
  const put = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/a.txt",
    headers: { authorization: `Bearer ${writer}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
    body: Buffer.from("one"),
  });
  assert.equal(put.status, 200, put.body.toString("utf8"));
  const read = { authorization: `Bearer ${reader}`, "x-cumulus-purpose": "drive.read" };
  for (const query of [
    "op=trash&bucket=drive&key=a.txt",
    "op=star&bucket=drive&key=a.txt&starred=1",
    "op=invite&bucket=drive&key=a.txt&role=editor&cid=cid_mallory",
    "op=restore-version&bucket=drive&key=a.txt&versionId=ver_0",
    "op=restore&bucket=drive&key=a.txt",
  ]) {
    const res = await call(fx.port, { path: `/v1/parity?${query}`, headers: read });
    assert.equal(res.status, 405, `${query}: ${res.body.toString("utf8")}`);
  }
  const listed = await call(fx.port, { path: "/v1/objects/drive", headers: read });
  const objects = JSON.parse(listed.body.toString("utf8")).objects;
  assert.equal(objects.length, 1);
  assert.ok(!objects[0].starred);
  const versions = await call(fx.port, { path: "/v1/parity?op=versions&bucket=drive&key=a.txt", headers: read });
  assert.equal(versions.status, 200);
  const activity = await call(fx.port, { path: "/v1/parity?op=activity", headers: read });
  assert.equal(activity.status, 200);
  const actions = JSON.parse(activity.body.toString("utf8")).events.map((e) => e.action);
  assert.deepEqual(actions, ["upload"]);
});

test("star follows the Supabase function: true/1/\"1\"/\"true\" star, \"false\"/0/\"0\" unstar", async (t) => {
  const fx = await fixture(t);
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const write = { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write" };
  await call(fx.port, { method: "PUT", path: "/v1/objects/drive/a.txt", headers: { ...write, "content-type": "text/plain" }, body: Buffer.from("x") });
  for (const [starred, expected] of [[true, 1], ["false", 0], [1, 1], ["0", 0], ["true", 1], [false, 0], ["1", 1], ["yes", 0]]) {
    const res = await call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...write, "content-type": "application/json" },
      body: JSON.stringify({ op: "star", bucket: "drive", key: "a.txt", starred }),
    });
    assert.equal(res.status, 200);
    const listed = await call(fx.port, { path: "/v1/objects/drive?view=starred", headers: { ...write, "x-cumulus-purpose": "drive.read" } });
    assert.equal(JSON.parse(listed.body.toString("utf8")).objects.length, expected, JSON.stringify(starred));
  }
});

test("a grantee shared the same path by two owners still reads the live one when the other is trashed", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 5_000, defaultTenantObjects: 20 });
  const owners = [
    { name: "alpha", cid: "cid_alpha" },
    { name: "gamma", cid: "cid_gamma" },
  ];
  const granteeCid = "cid_beta";
  for (const owner of [...owners, { name: "beta", cid: granteeCid }]) {
    assert.equal((await createTenant(fx.port, fx.bootstrapToken, owner)).status, 201);
  }
  const all = ["drive.read", "drive.write", "drive.share"];
  const headers = async (cid, purpose) => ({
    authorization: `Bearer ${await tokenFor(fx.keys.privateKey, cid, all)}`,
    "x-cumulus-purpose": purpose,
  });
  const parity = async (cid, body) =>
    call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...(await headers(cid, "drive.write")), "content-type": "application/json" },
      body: JSON.stringify({ bucket: "drive", key: "same.txt", ...body }),
    });
  // alpha shares first, gamma second: alpha's grant is the first row in the table.
  for (const owner of owners) {
    const put = await call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/same.txt",
      headers: { ...(await headers(owner.cid, "drive.write")), "content-type": "text/plain" },
      body: Buffer.from(`from ${owner.name}`),
    });
    assert.equal(put.status, 200, put.body.toString("utf8"));
    assert.equal((await parity(owner.cid, { op: "invite", cid: granteeCid, role: "viewer" })).status, 201);
  }
  assert.equal((await parity("cid_alpha", { op: "trash" })).status, 200);

  const read = await call(fx.port, { path: "/v1/objects/drive/same.txt", headers: await headers(granteeCid, "drive.read") });
  assert.equal(read.status, 200, read.body.toString("utf8"));
  assert.equal(read.body.toString("utf8"), "from gamma");

  assert.equal((await parity("cid_gamma", { op: "trash" })).status, 200);
  const gone = await call(fx.port, { path: "/v1/objects/drive/same.txt", headers: await headers(granteeCid, "drive.read") });
  assert.equal(gone.status, 404);
});

test("uploading over a trashed file makes it live again (as the Supabase function does)", async (t) => {
  const fx = await fixture(t, {});
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const put = (body) =>
    call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/re.txt",
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
      body: Buffer.from(body),
    });
  const read = () =>
    call(fx.port, { path: "/v1/objects/drive/re.txt", headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" } });
  assert.equal((await put("old")).status, 200);
  const trashed = await call(fx.port, {
    method: "POST",
    path: "/v1/parity",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "application/json" },
    body: JSON.stringify({ op: "trash", bucket: "drive", key: "re.txt" }),
  });
  assert.equal(trashed.status, 200, trashed.body.toString("utf8"));
  const listed = async (view) => {
    const res = await call(fx.port, {
      path: `/v1/objects/drive?view=${view}`,
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" },
    });
    assert.equal(res.status, 200, res.body.toString("utf8"));
    return JSON.parse(res.body.toString("utf8")).objects.some((item) => item.object_key === "re.txt");
  };
  assert.equal(await listed("trash"), true);
  assert.equal(await listed("active"), false);
  assert.equal((await put("new")).status, 200);
  assert.equal(await listed("active"), true);
  assert.equal(await listed("trash"), false);
  assert.equal((await read()).body.toString("utf8"), "new");
});

test("activity uses the Supabase function's action names (upload, share, star, unstar, version, delete)", async (t) => {
  const fx = await fixture(t);
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write", "drive.share"]);
  const as = (purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const put = (body, keep) =>
    call(fx.port, {
      method: "PUT",
      path: "/v1/objects/drive/a.txt",
      headers: { ...as("drive.write"), "content-type": "text/plain", ...(keep ? { "x-cumulus-keep-version": "1" } : {}) },
      body: Buffer.from(body),
    });
  const parity = (body) =>
    call(fx.port, {
      method: "POST",
      path: "/v1/parity",
      headers: { ...as("drive.write"), "content-type": "application/json" },
      body: JSON.stringify({ bucket: "drive", key: "a.txt", ...body }),
    });
  assert.equal((await put("one")).status, 200);
  assert.equal((await put("two", true)).status, 200);
  assert.equal((await parity({ op: "star", starred: true })).status, 200);
  assert.equal((await parity({ op: "star", starred: false })).status, 200);
  const versions = await call(fx.port, { path: "/v1/parity?op=versions&bucket=drive&key=a.txt", headers: as("drive.read") });
  const versionId = JSON.parse(versions.body.toString("utf8")).versions[0].id;
  assert.equal((await parity({ op: "restore-version", versionId })).status, 200);
  const share = await call(fx.port, {
    method: "POST",
    path: "/v1/shares",
    headers: { ...as("drive.share"), "content-type": "application/json" },
    body: JSON.stringify({ bucket: "drive", key: "a.txt", ttlSeconds: 60 }),
  });
  assert.equal(share.status, 201, share.body.toString("utf8"));
  const del = await call(fx.port, { method: "DELETE", path: "/v1/objects/drive/a.txt", headers: as("drive.write") });
  assert.ok(del.status === 200 || del.status === 204, del.body.toString("utf8"));
  const activity = await call(fx.port, { path: "/v1/parity?op=activity", headers: as("drive.read") });
  const actions = JSON.parse(activity.body.toString("utf8")).events.map((e) => e.action);
  assert.deepEqual([...actions].sort(), ["delete", "share", "star", "unstar", "upload", "upload", "version"]);
});

test("cloud plane drops a malformed preview class, sealed name and content type instead of storing them", async (t) => {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 10_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_alpha", ["drive.read", "drive.write"]);
  const put = (key, headers) =>
    call(fx.port, {
      method: "PUT",
      path: `/v1/objects/drive/${key}`,
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", ...headers },
      body: Buffer.from("x"),
    });
  assert.equal((await put("bad.bin", { "content-type": `text/${"x".repeat(200)}`, "x-cumulus-preview-class": "exe", "x-cumulus-sealed-name": "<b>name</b>" })).status, 200);
  assert.equal((await put("good.png", { "content-type": "Image/PNG; charset=binary", "x-cumulus-preview-class": "IMAGE", "x-cumulus-sealed-name": "v1:abc==" })).status, 200);
  // "true" keeps the old version, as on the Edge Function (only "1" did before).
  assert.equal((await put("good.png", { "content-type": "image/png", "x-cumulus-keep-version": "true" })).status, 200);
  const listed = await call(fx.port, { path: "/v1/objects/drive", headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" } });
  assert.equal(listed.status, 200, listed.body.toString("utf8"));
  const byKey = Object.fromEntries(JSON.parse(listed.body.toString("utf8")).objects.map((o) => [o.object_key, o]));
  assert.equal(byKey["bad.bin"].content_type, "application/octet-stream");
  assert.equal(byKey["bad.bin"].preview_class, null);
  assert.equal(byKey["bad.bin"].sealed_name, null);
  assert.equal(byKey["good.png"].content_type, "image/png");
  assert.equal(byKey["good.png"].preview_class, "image");
  assert.equal(byKey["good.png"].sealed_name, "v1:abc==");
  const versions = await call(fx.port, {
    path: "/v1/parity?op=versions&bucket=drive&key=good.png",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.read" },
  });
  assert.equal(JSON.parse(versions.body.toString("utf8")).versions.length, 1);
});
