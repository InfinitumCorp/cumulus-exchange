import assert from "node:assert/strict";
import { test } from "node:test";
import { call, createTenant, fixture, tokenFor } from "./helpers.mjs";

// Concurrent public-link downloads: the per-share compare-and-set counter must hold under bursts,
// unlimited links must never be throttled by it, and refused requests must not use up downloads.

async function setup(t) {
  const fx = await fixture(t, {
    projectBytes: 10_000,
    maxFileBytes: 1000,
    defaultTenantBytes: 10_000,
    defaultTenantObjects: 20,
  });
  const created = await createTenant(fx.port, fx.bootstrapToken, { name: "zeta", cid: "cid_zeta" });
  assert.equal(created.status, 201);
  const token = await tokenFor(fx.keys.privateKey, "cid_zeta", ["drive.read", "drive.write", "drive.share"]);
  const put = await call(fx.port, {
    method: "PUT",
    path: "/v1/objects/drive/burst.txt",
    headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.write", "content-type": "text/plain" },
    body: Buffer.from("payload"),
  });
  assert.equal(put.status, 200, put.body.toString("utf8"));
  /** @param {Record<string, unknown>} options */
  const share = async (options) => {
    const res = await call(fx.port, {
      method: "POST",
      path: "/v1/shares",
      headers: { authorization: `Bearer ${token}`, "x-cumulus-purpose": "drive.share", "content-type": "application/json" },
      body: JSON.stringify({ bucket: "drive", key: "burst.txt", ttlSeconds: 600, ...options }),
    });
    assert.equal(res.status, 201, res.body.toString("utf8"));
    return JSON.parse(res.body.toString("utf8"));
  };
  /** @param {string} id */
  const countFor = async (id) => {
    const rows = await fx.app.drive.db.query("select download_count, max_downloads from shares where id = $1", [id]);
    return { count: Number(rows[0].download_count), max: rows[0].max_downloads == null ? null : Number(rows[0].max_downloads) };
  };
  /** @param {string} url @param {number} n */
  const burst = (url, n) => Promise.all(Array.from({ length: n }, () => call(fx.port, { path: url })));
  return { fx, share, countFor, burst };
}

test("an unlimited link serves every concurrent download and still counts them", async (t) => {
  const { share, countFor, burst } = await setup(t);
  const open = await share({});
  const results = await burst(open.url, 15);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal(r.body.toString("utf8"), "payload");
  }
  assert.deepEqual(await countFor(open.shareId), { count: 15, max: null });
  // A second burst is still fine: there is no hidden cap.
  const again = await burst(open.url, 5);
  assert.deepEqual(again.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal((await countFor(open.shareId)).count, 20);
});

test("limited and unlimited links on the same file are counted separately under interleaved bursts", async (t) => {
  const { share, countFor, burst } = await setup(t);
  const one = await share({ maxDownloads: 1 });
  const three = await share({ maxDownloads: 3 });
  const open = await share({});
  const [oneRes, threeRes, openRes] = await Promise.all([burst(one.url, 6), burst(three.url, 8), burst(open.url, 10)]);
  const statuses = (/** @type {{ status: number }[]} */ rs) => rs.map((r) => r.status).sort();
  assert.deepEqual(statuses(oneRes), [200, 403, 403, 403, 403, 403]);
  assert.deepEqual(statuses(threeRes), [200, 200, 200, 403, 403, 403, 403, 403]);
  assert.deepEqual(statuses(openRes), Array(10).fill(200));
  for (const r of [...oneRes, ...threeRes].filter((x) => x.status === 403)) {
    assert.equal(JSON.parse(r.body.toString("utf8")).error.code, "DownloadLimit");
    assert.equal(r.body.toString("utf8").includes("payload"), false);
  }
  // The counter never passes the limit, even though more requests raced for it.
  assert.deepEqual(await countFor(one.shareId), { count: 1, max: 1 });
  assert.deepEqual(await countFor(three.shareId), { count: 3, max: 3 });
  assert.deepEqual(await countFor(open.shareId), { count: 10, max: null });
});

test("concurrent wrong-password requests do not use up a limited link", async (t) => {
  const { share, countFor, burst } = await setup(t);
  const locked = await share({ password: "right-one", maxDownloads: 2 });
  // Fewer than the lockout threshold, so the right password still works afterwards.
  const wrong = await burst(`${locked.url}&password=nope`, 5);
  assert.deepEqual(wrong.map((r) => r.status), [401, 401, 401, 401, 401]);
  const missing = await burst(locked.url, 3);
  assert.deepEqual(missing.map((r) => r.status), [401, 401, 401]);
  assert.equal((await countFor(locked.shareId)).count, 0);
  const right = await burst(`${locked.url}&password=right-one`, 5);
  assert.deepEqual(right.map((r) => r.status).sort(), [200, 200, 403, 403, 403]);
  assert.equal((await countFor(locked.shareId)).count, 2);
});

test("a link revoked between the share read and the download claim is refused and not counted", async (t) => {
  const { fx, share, countFor, burst } = await setup(t);
  const db = fx.app.drive.db;
  const query = db.query;
  // Lands a revoke just before the counting update, after openShare has read the share as valid.
  let revokeNext = null;
  db.query = async (sql, params) => {
    if (revokeNext && /^update shares set download_count/.test(sql)) {
      const id = revokeNext;
      revokeNext = null;
      await query("update shares set revoked_at = $2 where id = $1", [id, new Date().toISOString()]);
    }
    return query(sql, params);
  };
  t.after(() => {
    db.query = query;
  });

  for (const options of [{ maxDownloads: 3 }, {}]) {
    const link = await share(options);
    revokeNext = link.shareId;
    const [refused] = await burst(link.url, 1);
    assert.equal(revokeNext, null, "the revoke landed mid-request");
    assert.equal(refused.status, 403, refused.body.toString("utf8"));
    assert.equal(JSON.parse(refused.body.toString("utf8")).error.code, "AccessDenied");
    assert.equal(refused.body.toString("utf8").includes("payload"), false);
    assert.equal((await countFor(link.shareId)).count, 0);
  }

  // An exhausted (not revoked) link still reports DownloadLimit.
  const one = await share({ maxDownloads: 1 });
  const results = await burst(one.url, 3);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403, 403]);
  for (const r of results.filter((x) => x.status === 403)) {
    assert.equal(JSON.parse(r.body.toString("utf8")).error.code, "DownloadLimit");
  }
});

test("a file trashed between the trash check and the download claim is not served and uses no download", async (t) => {
  const { fx, share, countFor, burst } = await setup(t);
  const db = fx.app.drive.db;
  const query = db.query;
  // Lands a trash just before the counting update, after openShare has checked the file is live.
  let trashNext = false;
  db.query = async (sql, params) => {
    if (trashNext && /^update shares set download_count = download_count \+ 1/.test(sql)) {
      trashNext = false;
      await query("update objects set trashed_at = $1 where bucket = 'drive' and object_key = 'burst.txt'", [new Date().toISOString()]);
    }
    return query(sql, params);
  };
  t.after(() => {
    db.query = query;
  });

  for (const options of [{ maxDownloads: 1 }, {}]) {
    const link = await share(options);
    trashNext = true;
    const [refused] = await burst(link.url, 1);
    assert.equal(trashNext, false, "the trash landed mid-request");
    assert.equal(refused.status, 404, refused.body.toString("utf8"));
    assert.equal(JSON.parse(refused.body.toString("utf8")).error.code, "NoSuchKey");
    assert.equal(refused.body.toString("utf8").includes("payload"), false);
    assert.equal((await countFor(link.shareId)).count, 0);

    // Restoring the file brings the link back, with its full allowance.
    await query("update objects set trashed_at = null where bucket = 'drive' and object_key = 'burst.txt'", []);
    const [served] = await burst(link.url, 1);
    assert.equal(served.status, 200, served.body.toString("utf8"));
    assert.equal(served.body.toString("utf8"), "payload");
    assert.equal((await countFor(link.shareId)).count, 1);
  }
});

test("a share download that fails to read from storage is not counted", async (t) => {
  const { fx, share, countFor, burst } = await setup(t);
  const storage = fx.app.drive.storage;
  const get = storage.get;
  let fault = null;
  storage.get = async (tenantId, blobId) => {
    if (fault === "error") throw new Error("storage is down");
    if (fault === "corrupt") return Buffer.from("not the stored ciphertext");
    return get.call(storage, tenantId, blobId);
  };
  t.after(() => {
    storage.get = get;
  });

  for (const options of [{ maxDownloads: 1 }, {}]) {
    const link = await share(options);
    for (const next of ["error", "corrupt"]) {
      fault = next;
      const [failed] = await burst(link.url, 1);
      assert.equal(failed.status, 500, `${next}: ${failed.body.toString("utf8")}`);
      assert.equal((await countFor(link.shareId)).count, 0, `${next}: nothing was served`);
    }
    fault = null;
    const [served] = await burst(link.url, 1);
    assert.equal(served.status, 200, served.body.toString("utf8"));
    assert.equal(served.body.toString("utf8"), "payload");
    assert.equal((await countFor(link.shareId)).count, 1);
  }
});
