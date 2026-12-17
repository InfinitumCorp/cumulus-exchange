import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const ISSUER_PATH = "/realms/cumulus";
const ADA = "cid_11111111-2222-4333-8444-555555555555";
const BOB = "cid_22222222-3333-4444-8555-666666666666";

test("hosted Drive keeps versions, grants a Cumulus ID, and limits a password share", async (t) => {
  const { state, tokenFor, call, drive, logs: logOf } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const bob = await tokenFor(BOB);
  const first = await call("PUT", "/v1/objects/drive/hello.txt", ada, "drive.write", Buffer.from("one"), {
    "content-type": "text/plain",
    "x-cumulus-preview-class": "text",
  });
  assert.equal(first.status, 200, `${first.text}\n${logOf()}`);
  const read = await call("GET", "/v1/objects/drive/hello.txt", ada, "drive.read");
  assert.equal(read.text, "one");
  assert.equal(read.headers.get("cache-control"), "private, no-store");
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  const hidden = await call("GET", "/v1/objects/drive/hello.txt", bob, "drive.read");
  assert.equal(hidden.status, 404);

  const second = await call("PUT", "/v1/objects/drive/hello.txt", ada, "drive.write", Buffer.from("two"), {
    "content-type": "text/plain",
    "x-cumulus-keep-version": "1",
  });
  assert.equal(second.status, 200, `${second.text}\n${logOf()}`);
  const current = await call("GET", "/v1/objects/drive/hello.txt", ada, "drive.read");
  assert.equal(current.text, "two");
  const usage = await call("GET", "/v1/usage", ada, "drive.read");
  assert.equal(JSON.parse(usage.text).usedBytes, 3);
  const history = await call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({
    op: "versions",
    bucket: "drive",
    key: "hello.txt",
  })), { "content-type": "application/json" });
  assert.equal(history.status, 200, history.text);
  const versions = JSON.parse(history.text).versions;
  assert.equal(versions.length, 1);
  const restored = await call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({
    op: "restore-version",
    bucket: "drive",
    key: "hello.txt",
    versionId: versions[0].id,
  })), { "content-type": "application/json" });
  assert.equal(restored.status, 200, `${restored.text}\n${logOf()}`);
  const rolled = await call("GET", "/v1/objects/drive/hello.txt", ada, "drive.read");
  assert.equal(rolled.text, "one");

  const invite = await call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({
    op: "invite",
    bucket: "drive",
    key: "hello.txt",
    cid: BOB,
    role: "viewer",
  })), { "content-type": "application/json" });
  assert.equal(invite.status, 201, `${invite.text}\n${logOf()}`);
  const shared = await call("GET", "/v1/objects/drive/hello.txt", bob, "drive.read");
  assert.equal(shared.status, 200, shared.text);
  assert.equal(shared.text, "one");

  const share = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({
    bucket: "drive",
    key: "hello.txt",
    ttlSeconds: 60,
    password: "share-secret",
    maxDownloads: 1,
  })), { "content-type": "application/json" });
  assert.equal(share.status, 201, share.text);
  const link = new URL(JSON.parse(share.text).url);
  assert.equal(link.host, "drive.cumuluscloud.app");
  const denied = await fetch(`${drive}${link.pathname}${link.search}`);
  assert.equal(denied.status, 401);
  const opened = await fetch(`${drive}${link.pathname}${link.search}&password=share-secret`);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("cache-control"), "private, no-store");
  assert.equal(await opened.text(), "one");
  const limited = await fetch(`${drive}${link.pathname}${link.search}&password=share-secret`);
  assert.equal(limited.status, 403);
  assert.equal((await limited.json()).error.code, "DownloadLimit");
  assert.equal(state.shares[0].download_count, 1, "only the served download is counted");

  const removed = await call("DELETE", "/v1/objects/drive/hello.txt", ada, "drive.write");
  assert.equal(removed.status, 204, removed.text);
  const after = await call("GET", "/v1/usage", ada, "drive.read");
  assert.equal(JSON.parse(after.text).usedBytes, 0, logOf());
});


test("hosted Drive counts concurrent share downloads with an atomic claim", async (t) => {
  const { state, tokenFor, call, drive, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = await call("PUT", "/v1/objects/drive/burst.txt", ada, "drive.write", Buffer.from("burst"), {
    "content-type": "text/plain",
  });
  assert.equal(put.status, 200, `${put.text}\n${logs()}`);

  async function makeShare(options) {
    const made = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({
      bucket: "drive",
      key: "burst.txt",
      ttlSeconds: 120,
      ...options,
    })), { "content-type": "application/json" });
    assert.equal(made.status, 201, `${made.text}\n${logs()}`);
    const link = new URL(JSON.parse(made.text).url);
    const id = link.searchParams.get("shareId");
    return { href: `${drive}${link.pathname}${link.search}`, row: () => state.shares.find((row) => row.id === id) };
  }
  async function burst(href, count, suffix = "") {
    return await Promise.all(Array.from({ length: count }, async () => {
      const response = await fetch(`${href}${suffix}`);
      const body = await response.text();
      return { status: response.status, body };
    }));
  }
  function tally(results) {
    const served = results.filter((r) => r.status === 200);
    for (const r of served) assert.equal(r.body, "burst");
    const limited = results.filter((r) => r.status === 403 && JSON.parse(r.body).error.code === "DownloadLimit");
    return { served: served.length, limited: limited.length, other: results.length - served.length - limited.length };
  }

  // A 3-download link hit by 10 parallel requests: every lost compare-and-set means another request
  // counted, so exactly 3 are served, the rest are refused, and the count never passes the limit.
  const three = await makeShare({ maxDownloads: 3 });
  assert.deepEqual(tally(await burst(three.href, 10)), { served: 3, limited: 7, other: 0 });
  assert.equal(three.row().download_count, 3);

  // A limited and an unlimited link on the same file, interleaved in one burst.
  const four = await makeShare({ maxDownloads: 4 });
  const open = await makeShare({});
  const [limitedResults, openResults] = await Promise.all([burst(four.href, 10), burst(open.href, 10)]);
  assert.deepEqual(tally(limitedResults), { served: 4, limited: 6, other: 0 });
  assert.equal(four.row().download_count, 4);
  // An unlimited link always serves. Its count is statistics: a request may give up claiming after
  // 5 lost races, but each lost race means another download was counted, so at least 5 are.
  assert.deepEqual(tally(openResults), { served: 10, limited: 0, other: 0 });
  const counted = open.row().download_count;
  assert.ok(counted >= 5 && counted <= 10, `unlimited link counted ${counted} of 10`);
  // Uncontended downloads are each counted exactly once.
  assert.deepEqual(tally(await burst(open.href, 1)), { served: 1, limited: 0, other: 0 });
  assert.deepEqual(tally(await burst(open.href, 1)), { served: 1, limited: 0, other: 0 });
  assert.equal(open.row().download_count, counted + 2);

  // Wrong or missing passwords in parallel are 401 and use up nothing; then a correct burst on a
  // 2-download link serves exactly 2.
  const guarded = await makeShare({ maxDownloads: 2, password: "burst-secret" });
  const wrong = [...(await burst(guarded.href, 3, "&password=nope")), ...(await burst(guarded.href, 2))];
  assert.deepEqual(wrong.map((r) => r.status), [401, 401, 401, 401, 401]);
  assert.equal(guarded.row().download_count, 0);
  assert.deepEqual(tally(await burst(guarded.href, 5, "&password=burst-secret")), { served: 2, limited: 3, other: 0 });
  assert.equal(guarded.row().download_count, 2);

  // The limits held per link: the 3-download link is still exhausted after the other bursts.
  assert.deepEqual(tally(await burst(three.href, 1)), { served: 0, limited: 1, other: 0 });
  assert.equal(three.row().download_count, 3);
});

test("hosted Drive does not serve or count a share download of a file trashed mid-request", async (t) => {
  const { state, tokenFor, call, drive, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = await call("PUT", "/v1/objects/drive/bin.txt", ada, "drive.write", Buffer.from("binned"), {
    "content-type": "text/plain",
  });
  assert.equal(put.status, 200, `${put.text}\n${logs()}`);
  const object = () => state.objects.find((row) => row.object_key === "bin.txt");

  for (const options of [{ maxDownloads: 1 }, {}]) {
    const made = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({
      bucket: "drive",
      key: "bin.txt",
      ttlSeconds: 120,
      ...options,
    })), { "content-type": "application/json" });
    assert.equal(made.status, 201, `${made.text}\n${logs()}`);
    const link = new URL(JSON.parse(made.text).url);
    const id = link.searchParams.get("shareId");
    const href = `${drive}${link.pathname}${link.search}`;
    const count = () => state.shares.find((row) => row.id === id).download_count;

    // Trash the file just before the download-count compare-and-set, after the function has
    // already seen it as live.
    state.beforePatch = (table, url) => {
      if (table !== "shares" || !url.searchParams.has("download_count")) return;
      object().trashed_at = new Date().toISOString();
      state.beforePatch = null;
    };
    const response = await fetch(href);
    const body = await response.text();
    assert.equal(response.status, 404, `${JSON.stringify(options)}: ${body}\n${logs()}`);
    assert.equal(JSON.parse(body).error.code, "NoSuchKey");
    assert.equal(body.includes("binned"), false, "no file bytes after a trash");
    assert.equal(state.beforePatch, null, "the trash landed mid-request");
    assert.equal(count(), 0, "the claimed download is given back");

    // After a restore the link serves again; the one-download link still has its download.
    object().trashed_at = null;
    const ok = await fetch(href);
    assert.equal(ok.status, 200, logs());
    assert.equal(await ok.text(), "binned");
    assert.equal(count(), 1);
  }
});

test("hosted Drive gives a share download back when the stored bytes cannot be read", async (t) => {
  const { state, tokenFor, call, drive, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = await call("PUT", "/v1/objects/drive/flaky.txt", ada, "drive.write", Buffer.from("flaky"), {
    "content-type": "text/plain",
  });
  assert.equal(put.status, 200, `${put.text}\n${logs()}`);

  for (const options of [{ maxDownloads: 1 }, {}]) {
    const made = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({
      bucket: "drive",
      key: "flaky.txt",
      ttlSeconds: 120,
      ...options,
    })), { "content-type": "application/json" });
    assert.equal(made.status, 201, `${made.text}\n${logs()}`);
    const link = new URL(JSON.parse(made.text).url);
    const id = link.searchParams.get("shareId");
    const href = `${drive}${link.pathname}${link.search}`;
    const count = () => state.shares.find((row) => row.id === id).download_count;

    for (const [fault, code] of [["error", "StorageError"], ["corrupt", "ChecksumMismatch"]]) {
      state.blobFault = fault;
      const response = await fetch(href);
      const body = await response.text();
      assert.equal(response.status, 500, `${fault}: ${body}\n${logs()}`);
      assert.equal(JSON.parse(body).error.code, code);
      assert.equal(count(), 0, `${fault}: nothing was served, so nothing is counted`);
    }

    state.blobFault = null;
    const ok = await fetch(href);
    assert.equal(ok.status, 200, logs());
    assert.equal(await ok.text(), "flaky");
    assert.equal(count(), 1);
  }
});

test("hosted Drive serves the current file when an overwrite or delete lands mid-download", async (t) => {
  const { state, tokenFor, call, drive, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const bob = await tokenFor(BOB);
  const put = async (text) => {
    const res = await call("PUT", "/v1/objects/drive/moving.txt", ada, "drive.write", Buffer.from(text), { "content-type": "text/plain" });
    assert.equal(res.status, 200, `${res.text}\n${logs()}`);
  };
  await put("v0");
  const json = { "content-type": "application/json" };
  const invite = await call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({ op: "invite", bucket: "drive", key: "moving.txt", cid: BOB, role: "viewer" })), json);
  assert.equal(invite.status, 201, invite.text);
  const made = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({ bucket: "drive", key: "moving.txt", ttlSeconds: 120, maxDownloads: 4 })), json);
  assert.equal(made.status, 201, made.text);
  const link = new URL(JSON.parse(made.text).url);
  const count = () => state.shares[0].download_count;

  /** Runs `change` after the function has read the row and before it reads the blob. */
  const during = (change) => {
    state.beforeBlobGet = async () => {
      state.beforeBlobGet = null;
      await change();
    };
  };
  const readers = {
    owner: () => call("GET", "/v1/objects/drive/moving.txt", ada, "drive.read"),
    grantee: () => call("GET", "/v1/objects/drive/moving.txt", bob, "drive.read"),
    link: async () => {
      const response = await fetch(`${drive}${link.pathname}${link.search}`);
      return { status: response.status, text: await response.text() };
    },
  };
  let version = 0;
  for (const [name, read] of Object.entries(readers)) {
    const next = `v${++version}`;
    during(() => put(next));
    const res = await read();
    assert.equal(res.status, 200, `${name}: ${res.text}\n${logs()}`);
    assert.equal(res.text, next, name);
    assert.equal(state.beforeBlobGet, null, "the overwrite landed mid-request");
  }
  assert.equal(count(), 1);

  during(async () => {
    const res = await call("DELETE", "/v1/objects/drive/moving.txt", ada, "drive.write");
    assert.equal(res.status, 204, res.text);
  });
  const gone = await readers.link();
  assert.equal(gone.status, 404, `${gone.text}\n${logs()}`);
  assert.equal(JSON.parse(gone.text).error.code, "NoSuchKey");
});

/**
 * Boots the Supabase Drive edge function under Deno against an in-process mock of the Cumulus ID
 * issuer, PostgREST and S3. The function always listens on :8000, so every test that uses this
 * helper lives in this file (node:test runs tests within one file one after another).
 */
test("hosted Drive refuses a share link revoked between the read and the download claim", async (t) => {
  const { state, tokenFor, call, drive, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = await call("PUT", "/v1/objects/drive/race.txt", ada, "drive.write", Buffer.from("race"), {
    "content-type": "text/plain",
  });
  assert.equal(put.status, 200, `${put.text}\n${logs()}`);
  async function makeShare(options) {
    const made = await call("POST", "/v1/shares", ada, "drive.share", Buffer.from(JSON.stringify({
      bucket: "drive",
      key: "race.txt",
      ttlSeconds: 120,
      ...options,
    })), { "content-type": "application/json" });
    assert.equal(made.status, 201, `${made.text}\n${logs()}`);
    const link = new URL(JSON.parse(made.text).url);
    const id = link.searchParams.get("shareId");
    return { href: `${drive}${link.pathname}${link.search}`, row: () => state.shares.find((row) => row.id === id) };
  }
  // Lands a revoke on the share just before the function's download-count compare-and-set, i.e.
  // after it has already read the share as valid.
  function revokeBeforeClaim(share) {
    state.beforePatch = (table, url) => {
      if (table !== "shares" || !url.searchParams.has("download_count")) return;
      share.row().revoked_at = new Date().toISOString();
      state.beforePatch = null;
    };
  }

  for (const options of [{ maxDownloads: 3 }, {}]) {
    const share = await makeShare(options);
    revokeBeforeClaim(share);
    const response = await fetch(share.href);
    const body = await response.text();
    assert.equal(response.status, 403, `${JSON.stringify(options)}: ${body}\n${logs()}`);
    assert.equal(JSON.parse(body).error.code, "AccessDenied");
    assert.equal(body.includes("race"), false, "no file bytes after a revoke");
    assert.equal(share.row().download_count, 0, "a refused download is not counted");
    assert.equal(state.beforePatch, null, "the revoke landed mid-request");
    // Later requests see the revoke at the first read.
    const again = await fetch(share.href);
    assert.equal(again.status, 403);
    assert.equal((await again.json()).error.code, "AccessDenied");
  }

  // Control: without a revoke the same kind of link still serves and counts.
  const live = await makeShare({ maxDownloads: 1 });
  const ok = await fetch(live.href);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "race");
  assert.equal(live.row().download_count, 1);
});

test("hosted Drive keeps the version when a restore cannot swap the file", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = (body, keep) => call("PUT", "/v1/objects/drive/roll.txt", ada, "drive.write", Buffer.from(body), {
    "content-type": "text/plain",
    ...(keep ? { "x-cumulus-keep-version": "1" } : {}),
  });
  assert.equal((await put("first")).status, 200, logs());
  assert.equal((await put("second", true)).status, 200, logs());
  const [kept] = state.versions;
  const restore = () => call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({
    op: "restore-version",
    bucket: "drive",
    key: "roll.txt",
    versionId: kept.id,
  })), { "content-type": "application/json" });
  const read = async () => (await call("GET", "/v1/objects/drive/roll.txt", ada, "drive.read")).text;
  const untouched = () => {
    assert.deepEqual(state.versions.map((row) => row.id), [kept.id], "the version survives and no copy is left");
  };

  state.patchFault = "objects";
  const failed = await restore();
  assert.ok(failed.status >= 500, `${failed.status} ${failed.text}`);
  state.patchFault = null;
  untouched();
  assert.equal(await read(), "second");

  // Another writer replaces the file after the restore has read it: the restore must not overwrite it.
  const object = state.objects.find((row) => row.object_key === "roll.txt");
  const blobId = object.blob_id;
  state.beforePatch = (table) => {
    if (table !== "objects") return;
    object.blob_id = "f".repeat(32);
    state.beforePatch = null;
  };
  const raced = await restore();
  assert.equal(raced.status, 409, `${raced.text}\n${logs()}`);
  assert.equal(object.blob_id, "f".repeat(32));
  untouched();
  object.blob_id = blobId;

  assert.equal((await restore()).status, 200, logs());
  assert.equal(await read(), "first");
  assert.equal(state.versions.length, 1);
  assert.notEqual(state.versions[0].id, kept.id);
  assert.notEqual(state.versions[0].blob_id, object.blob_id);
});

test("hosted Drive removes a kept version and survives a restore racing the removal", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = async (body) => {
    const response = await call("PUT", "/v1/objects/drive/v.txt", ada, "drive.write", Buffer.from(body), {
      "content-type": "text/plain",
      "x-cumulus-keep-version": "1",
    });
    assert.equal(response.status, 200, `${response.text}\n${logs()}`);
  };
  const parity = (op, versionId) =>
    call("POST", "/v1/parity", ada, "drive.write", Buffer.from(JSON.stringify({ op, bucket: "drive", key: "v.txt", versionId })), { "content-type": "application/json" });
  const read = async () => (await call("GET", "/v1/objects/drive/v.txt", ada, "drive.read")).text;
  // The mock has no insert trigger, so used_bytes holds only what the function charges itself.
  await put("first");
  await put("second!");
  await put("third");
  const charged = state.tenants[0].used_bytes;
  const [first, second] = state.versions.map((row) => row.id);

  assert.equal((await parity("delete-version", first)).status, 200, logs());
  assert.equal((await parity("delete-version", first)).status, 404);
  assert.equal(state.versions.length, 1);
  assert.equal(state.blobs.size, 2);
  assert.equal(state.tenants[0].used_bytes, charged - "first".length);

  // The version is removed after the restore has read it and before the restore swaps the file.
  state.beforePatch = async (table) => {
    if (table !== "objects") return;
    state.beforePatch = null;
    assert.equal((await parity("delete-version", second)).status, 200, logs());
  };
  const restored = await parity("restore-version", second);
  assert.equal(restored.status, 404, `${restored.text}\n${logs()}`);
  assert.equal(await read(), "third", logs());
  assert.equal(state.versions.length, 0, "no copy is left behind");
  assert.equal(state.blobs.size, 1);
  assert.equal(state.tenants[0].used_bytes, charged - "first".length - "second!".length);
});

test("hosted Drive does not lose or miscount bytes when writes to one key race", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = (key, body, keep) => call("PUT", `/v1/objects/drive/${key}`, ada, "drive.write", Buffer.from(body), {
    "content-type": "text/plain",
    ...(keep ? { "x-cumulus-keep-version": "1" } : {}),
  });
  const read = async (key) => (await call("GET", `/v1/objects/drive/${key}`, ada, "drive.read")).text;
  // Runs a second upload just before the first one swaps the row.
  const during = (write) => {
    state.beforePatch = async (table) => {
      if (table !== "objects") return;
      state.beforePatch = null;
      assert.equal((await write()).status, 200, logs());
    };
  };
  const used = () => state.tenants[0].used_bytes;
  // The mock has no insert trigger, so used_bytes holds only what the function charges itself.
  assert.equal((await put("a.txt", "1")).status, 200, logs());

  during(() => put("a.txt", "winner-first"));
  assert.equal((await put("a.txt", "last")).status, 200, logs());
  assert.equal(await read("a.txt"), "last");
  assert.equal(state.blobs.size, 1, "both replaced blobs are removed");
  assert.equal(used(), "last".length - 1);

  // With kept versions every replaced generation stays listed, once.
  during(() => put("a.txt", "other", true));
  assert.equal((await put("a.txt", "newest", true)).status, 200, logs());
  assert.equal(await read("a.txt"), "newest");
  assert.equal(state.versions.length, 2);
  assert.equal(new Set(state.versions.map((row) => row.blob_id)).size, 2);
  assert.equal(state.blobs.size, 3);
  assert.equal(used(), "newest".length + "last".length + "other".length - 1);

  // Two uploads of a new key: the one that loses the insert overwrites instead of failing.
  state.beforeInsert = async () => {
    state.beforeInsert = null;
    assert.equal((await put("b.txt", "early")).status, 200, logs());
  };
  const late = await put("b.txt", "late");
  assert.equal(late.status, 200, `${late.text}\n${logs()}`);
  assert.equal(await read("b.txt"), "late");
  assert.equal(state.blobs.size, 4);

  // The swap is applied but its answer is lost: the upload reports failure, yet the file it now
  // points at must still be readable and the replaced generation still listed.
  state.lostReply = "objects";
  const lost = await put("a.txt", "kept-anyway", true);
  assert.ok(lost.status >= 500, `${lost.status} ${lost.text}`);
  state.lostReply = null;
  assert.equal(await read("a.txt"), "kept-anyway", logs());
  assert.equal(state.versions.length, 3);
});

test("hosted Drive delete racing an overwrite or another delete leaves no bytes or quota skew", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = async (key, body, keep = false) => {
    const response = await call("PUT", `/v1/objects/drive/${key}`, ada, "drive.write", Buffer.from(body), {
      "content-type": "text/plain",
      ...(keep ? { "x-cumulus-keep-version": "1" } : {}),
    });
    assert.equal(response.status, 200, `${response.text}\n${logs()}`);
  };
  const remove = (key) => call("DELETE", `/v1/objects/drive/${key}`, ada, "drive.write");
  const during = (target, write) => {
    state.beforeDelete = async (table) => {
      if (table !== target) return;
      state.beforeDelete = null;
      await write();
    };
  };
  // The mock has no quota trigger, so used_bytes holds only what the function charges itself.
  const used = () => state.tenants[0].used_bytes;

  // An overwrite lands just before the row is removed: its bytes and kept version go too.
  await put("a.txt", "1");
  during("objects", () => put("a.txt", "newer", true));
  assert.equal((await remove("a.txt")).status, 204, logs());
  assert.equal(state.beforeDelete, null, "the overwrite landed mid-delete");
  assert.equal(state.objects.length, 0);
  assert.equal(state.versions.length, 0);
  assert.equal(state.blobs.size, 0, "no orphaned blob");
  assert.equal(used(), "newer".length - 1);

  // Two deletes of a file with a kept version: its bytes are released once.
  state.tenants[0].used_bytes = 0;
  await put("b.txt", "old");
  await put("b.txt", "current", true);
  assert.equal(used(), 7);
  during("versions", async () => assert.equal((await remove("b.txt")).status, 204, logs()));
  assert.equal((await remove("b.txt")).status, 404, logs());
  assert.equal(used(), 7 - 3);
  assert.equal(state.blobs.size, 0);

  // A version row left pointing at the live bytes (a restore that could not drop it) was never
  // charged on its own, so deleting the file releases nothing extra for it.
  state.tenants[0].used_bytes = 0;
  await put("c.txt", "one");
  await put("c.txt", "two!", true);
  const live = state.objects.find((row) => row.object_key === "c.txt");
  state.versions.push({ ...state.versions[0], id: "ver_leftover", blob_id: live.blob_id, size_bytes: 4 });
  assert.equal((await remove("c.txt")).status, 204, logs());
  assert.equal(used(), 4 - 3);
  assert.equal(state.versions.length, 0);
  assert.equal(state.blobs.size, 0);
});

test("hosted Drive leaves no share link or grant behind a file deleted while it is being shared", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const put = async () => {
    const response = await call("PUT", "/v1/objects/drive/a.txt", ada, "drive.write", Buffer.from("1"), { "content-type": "text/plain" });
    assert.equal(response.status, 200, `${response.text}\n${logs()}`);
  };
  const remove = async () => assert.equal((await call("DELETE", "/v1/objects/drive/a.txt", ada, "drive.write")).status, 204, logs());
  const json = { "content-type": "application/json" };
  const creators = {
    shares: () => call("POST", "/v1/shares", ada, "drive.share", JSON.stringify({ bucket: "drive", key: "a.txt", ttlSeconds: 600 }), json),
    grants: () => call("POST", "/v1/parity", ada, "drive.write", JSON.stringify({ op: "invite", bucket: "drive", key: "a.txt", cid: "cid_bob", role: "viewer" }), json),
  };
  for (const [table, create] of Object.entries(creators)) {
    // The delete finishes between the file check and the insert.
    await put();
    state.insertTable = table;
    state.beforeInsert = async () => {
      state.beforeInsert = null;
      await remove();
    };
    const late = await create();
    assert.equal(state.beforeInsert, null, "the delete landed mid-create");
    assert.equal(late.status, 404, `${table}: ${late.text}\n${logs()}`);
    assert.equal(state[table].length, 0, `${table} row left for a deleted file`);

    // The row is created after the delete's first sweep, while the file still exists.
    await put();
    state.beforeDelete = async (target) => {
      if (target !== "objects") return;
      state.beforeDelete = null;
      assert.equal((await create()).status, 201, logs());
    };
    await remove();
    assert.equal(state.beforeDelete, null, "the create landed mid-delete");
    assert.equal(state[table].length, 0, `${table} row survived the delete`);
  }
});

test("hosted Drive lets the owner list and revoke Cumulus ID invites", async (t) => {
  const { tokenFor, call, logs, state } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const bob = await tokenFor(BOB);
  const json = { "content-type": "application/json" };
  const parity = (token, body, purpose = "drive.write") => call("POST", "/v1/parity", token, purpose, JSON.stringify(body), json);
  const put = await call("PUT", "/v1/objects/drive/a.txt", ada, "drive.write", Buffer.from("1"), { "content-type": "text/plain" });
  assert.equal(put.status, 200, `${put.text}\n${logs()}`);
  const invite = { op: "invite", bucket: "drive", key: "a.txt", cid: BOB, role: "viewer" };
  const first = await parity(ada, invite);
  assert.equal(first.status, 201, `${first.text}\n${logs()}`);
  const again = await parity(ada, { ...invite, role: "editor" });
  assert.equal(again.status, 201, `${again.text}\n${logs()}`);
  assert.equal(JSON.parse(again.text).id, JSON.parse(first.text).id, "a repeat invite keeps its id");
  assert.deepEqual(state.grants.map((row) => row.role), ["editor"]);
  // A second row, as stored before repeat invites were merged: revoking must take both.
  state.grants.push({ ...state.grants[0], id: "gr_00000000000000aa" });
  const listed = JSON.parse((await parity(ada, { op: "grants" }, "drive.read")).text).grants;
  assert.equal(listed.length, 2);
  assert.equal(listed[0].grantee_cid, BOB);
  const { id } = JSON.parse(first.text);

  assert.equal((await parity(ada, { op: "revoke-invite", id }, "drive.read")).status, 403);
  const stranger = await parity(bob, { op: "revoke-invite", id });
  assert.equal(stranger.status, 404, stranger.text);
  assert.equal((await call("GET", "/v1/objects/drive/a.txt", bob, "drive.read")).status, 200);

  // With the invite's id the grantee gets that file, not their own of the same name.
  const own = await call("PUT", "/v1/objects/drive/a.txt", bob, "drive.write", Buffer.from("2"), { "content-type": "text/plain" });
  assert.equal(own.status, 200, `${own.text}\n${logs()}`);
  const get = (token, query) => call("GET", `/v1/objects/drive/a.txt${query}`, token, "drive.read");
  assert.equal((await get(bob, "")).text, "2");
  const shared = await get(bob, `?grant=${id}`);
  assert.equal(shared.status, 200, `${shared.text}\n${logs()}`);
  assert.equal(shared.text, "1");
  assert.equal((await get(ada, `?grant=${id}`)).status, 404, "the invite is not the owner's to read through");
  assert.equal((await get(bob, "?grant=gr_nope")).status, 404);
  assert.equal((await get(bob, "?grant=")).status, 404);
  assert.equal((await call("DELETE", "/v1/objects/drive/a.txt", bob, "drive.write")).status, 204);

  const revoked = await parity(ada, { op: "revoke-invite", id });
  assert.equal(revoked.status, 200, `${revoked.text}\n${logs()}`);
  assert.equal((await call("GET", "/v1/objects/drive/a.txt", bob, "drive.read")).status, 404);
  assert.equal((await get(bob, `?grant=${id}`)).status, 404);
  assert.deepEqual(JSON.parse((await parity(bob, { op: "shared" })).text).grants, []);
  assert.deepEqual(JSON.parse((await parity(ada, { op: "grants" })).text).grants, []);
});

test("hosted Drive answers the same GET parity reads as the Node server", async (t) => {
  const { tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const bob = await tokenFor(BOB);
  const text = { "content-type": "text/plain" };
  const read = async (token, query) => {
    const res = await call("GET", `/v1/parity?${query}`, token, "drive.read");
    assert.equal(res.status, 200, `${query}: ${res.text}\n${logs()}`);
    return JSON.parse(res.text);
  };
  for (const [body, keep] of [["one", "0"], ["two2", "1"]]) {
    const put = await call("PUT", "/v1/objects/drive/a.txt", ada, "drive.write", Buffer.from(body), { ...text, "x-cumulus-keep-version": keep });
    assert.equal(put.status, 200, `${put.text}\n${logs()}`);
  }
  const invite = await call("POST", "/v1/parity", ada, "drive.write", JSON.stringify({ op: "invite", bucket: "drive", key: "a.txt", cid: BOB, role: "viewer" }), { "content-type": "application/json" });
  assert.equal(invite.status, 201, `${invite.text}\n${logs()}`);

  const { versions } = await read(ada, "op=versions&bucket=drive&key=a.txt");
  assert.equal(versions.length, 1);
  assert.equal(Number(versions[0].size_bytes), 3);
  assert.equal((await read(ada, "op=grants")).grants[0].grantee_cid, BOB);
  assert.equal((await read(bob, "op=shared")).grants[0].object_key, "a.txt");
  // Another account has no such file, and a GET never writes.
  assert.equal((await call("GET", "/v1/parity?op=versions&bucket=drive&key=a.txt", bob, "drive.read")).status, 404);
  assert.equal((await call("GET", "/v1/parity?op=trash&bucket=drive&key=a.txt", ada, "drive.write")).status, 405);
  assert.equal((await call("GET", "/v1/objects/drive/a.txt", ada, "drive.read")).status, 200);
});

test("hosted Drive in supabase mode reads as the user and writes as the service role", async (t) => {
  const { state, tokenFor, call, logs: logOf } = await startHostedDrive(t, { authMode: "supabase" });
  const sub = "11111111-2222-4333-8444-555555555555";
  state.identities.push({ user_id: sub, cid: ADA });
  state.tenants.push({ id: "tn_ada", name: "ada", cid: ADA, used_bytes: 0, max_bytes: 1000, max_objects: 5 });
  const ada = await tokenFor(sub);
  const put = async (body) => call("PUT", "/v1/objects/drive/hello.txt", ada, "drive.write", Buffer.from(body), {
    "content-type": "text/plain",
    "x-cumulus-keep-version": "1",
  });
  const first = await put("one");
  assert.equal(first.status, 200, `${first.text}\n${logOf()}`);
  const second = await put("two");
  assert.equal(second.status, 200, `${second.text}\n${logOf()}`);
  const read = await call("GET", "/v1/objects/drive/hello.txt", ada, "drive.read");
  assert.equal(read.text, "two");
  const removed = await call("DELETE", "/v1/objects/drive/hello.txt", ada, "drive.write");
  assert.equal(removed.status, 204, `${removed.text}\n${logOf()}`);
  const writes = state.requests.filter((request) => request.method !== "GET");
  assert.ok(writes.length > 4);
  assert.deepEqual(writes.filter((request) => request.bearer !== "service-role-test"), []);
  // Reads stay on the user's token, so row level security still applies to them.
  assert.ok(state.requests.some((request) => request.method === "GET" && request.table === "objects" && request.bearer === ada));
});

test("hosted Drive lists past the PostgREST row cap", async (t) => {
  const { state, tokenFor, call, logs } = await startHostedDrive(t);
  const ada = await tokenFor(ADA);
  const bob = await tokenFor(BOB);
  const json = { "content-type": "application/json" };
  const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
  for (const name of names) {
    const put = await call("PUT", `/v1/objects/drive/${name}`, ada, "drive.write", Buffer.from("1"), { "content-type": "text/plain" });
    assert.equal(put.status, 200, `${put.text}\n${logs()}`);
    const invite = await call("POST", "/v1/parity", ada, "drive.write", JSON.stringify({ op: "invite", bucket: "drive", key: name, cid: BOB, role: "viewer" }), json);
    assert.equal(invite.status, 201, `${invite.text}\n${logs()}`);
  }
  // PostgREST answers at most max_rows rows (1000 by default) and does not say more exist.
  state.maxRows = 2;
  const get = async (path, token) => {
    const res = await call("GET", path, token, "drive.read");
    assert.equal(res.status, 200, `${path}: ${res.text}\n${logs()}`);
    return JSON.parse(res.text);
  };
  const keys = (rows) => rows.map((row) => row.object_key).sort();
  assert.deepEqual(keys((await get("/v1/objects/drive", ada)).objects), names);
  assert.deepEqual(keys((await get("/v1/parity?op=grants", ada)).grants), names);
  assert.deepEqual(keys((await get("/v1/parity?op=shared", bob)).grants), names);
  // Every trashed file is left out of "shared", including those past the first page.
  for (const row of state.objects) if (row.object_key !== "a.txt") row.trashed_at = new Date().toISOString();
  assert.deepEqual(keys((await get("/v1/parity?op=shared", bob)).grants), ["a.txt"]);
  assert.deepEqual(keys((await get("/v1/objects/drive?view=trash", ada)).objects), names.slice(1));
});

async function startHostedDrive(t, { authMode = "cid" } = {}) {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const state = { tenants: [], objects: [], versions: [], shares: [], grants: [], activity: [], identities: [], requests: [], blobs: new Map() };
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    if (url.pathname === `${ISSUER_PATH}/protocol/openid-connect/certs`) {
      return send(res, 200, { keys: [jwk] });
    }
    if (url.pathname === `${ISSUER_PATH}/protocol/openid-connect/userinfo`) {
      const token = (req.headers.authorization ?? "").slice(7);
      const sub = tokens.get(token);
      if (!sub) return send(res, 401, { error: "invalid_token" });
      return send(res, 200, { sub });
    }
    if (url.pathname.startsWith("/s3/")) {
      if (req.method === "PUT") state.blobs.set(url.pathname, raw);
      if (req.method === "DELETE") state.blobs.delete(url.pathname);
      if (req.method === "GET") {
        // Test hook: answer a blob read with a storage error or altered bytes.
        if (state.blobFault === "error") return send(res, 500, "");
        // Test hook: runs before a blob is looked up, i.e. after the function has read the row.
        if (state.beforeBlobGet) await state.beforeBlobGet();
        if (state.blobFault === "corrupt") return send(res, 200, "not the stored ciphertext");
        const body = state.blobs.get(url.pathname);
        if (!body) return send(res, 404, "");
        res.writeHead(200);
        res.end(body);
        return;
      }
      res.writeHead(200);
      res.end();
      return;
    }
    if (url.pathname === "/rest/v1/rpc/note_retained_bytes") {
      const body = JSON.parse(raw.toString("utf8"));
      const tenant = state.tenants.find((row) => row.id === body.p_tenant);
      if (!tenant) return send(res, 400, { code: "23514", message: "tenant" });
      if (body.p_delta > 0 && tenant.used_bytes + body.p_delta > tenant.max_bytes) {
        return send(res, 400, { code: "23514", message: "quota" });
      }
      tenant.used_bytes = Math.max(0, tenant.used_bytes + body.p_delta);
      res.writeHead(204);
      res.end();
      return;
    }
    if (!url.pathname.startsWith("/rest/v1/")) return send(res, 404, { message: "missing" });
    const table = url.pathname.slice("/rest/v1/".length);
    state.requests.push({ method: req.method, table, bearer: (req.headers.authorization ?? "").slice(7) });
    const rows = state[table];
    if (!rows) return send(res, 404, { message: `no ${table}` });
    if (req.method === "POST") {
      const body = JSON.parse(raw.toString("utf8"));
      const conflict = url.searchParams.get("on_conflict");
      // Column default from the migrations: the download claim filters on download_count=eq.0.
      if (table === "shares") body.download_count ??= 0;
      // Test hook and primary key: lets a test create the same object key first.
      if (table === (state.insertTable ?? "objects") && state.beforeInsert) await state.beforeInsert();
      if (table === "objects" && state.objects.some((row) => ["tenant_id", "bucket", "object_key"].every((field) => row[field] === body[field]))) {
        return send(res, 409, { code: "23505", message: "duplicate key value" });
      }
      if (!(conflict && rows.some((row) => row[conflict] === body[conflict]))) rows.push(body);
      res.writeHead(201);
      res.end();
      return;
    }
    // Test hook: runs just before a PATCH is applied, so a test can land a concurrent change
    // (a revoke) between the function's read and its compare-and-set.
    if (req.method === "PATCH" && state.beforePatch) await state.beforePatch(table, url);
    // Same for a DELETE: lets a test land a write before the rows are removed.
    if (req.method === "DELETE" && state.beforeDelete) await state.beforeDelete(table, url);
    // Match after the hooks: the change they landed may have replaced the table.
    const matched = state[table].filter((row) => matches(row, url.searchParams));
    if (req.method === "GET") {
      const ordered = orderRows(matched, url.searchParams.get("order"));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const asked = Number(url.searchParams.get("limit")) || Infinity;
      // Test hook: state.maxRows is PostgREST's max_rows, a cap on every answer.
      return send(res, 200, ordered.slice(offset, offset + Math.min(asked, state.maxRows ?? Infinity)));
    }
    if (req.method === "PATCH") {
      // Test hook: answer a PATCH with a database error without applying it.
      if (state.patchFault === table) return send(res, 500, { message: "database unavailable" });
      const body = JSON.parse(raw.toString("utf8"));
      for (const row of matched) Object.assign(row, body);
      // Test hook: apply the PATCH, then lose the answer.
      if (state.lostReply === table) return send(res, 500, { message: "connection lost" });
      // Like PostgREST: "return=representation" answers 200 with the rows the PATCH changed (the
      // function's conditional swap and download-count compare-and-set treat an empty list as
      // "someone else won"), else 204.
      if (/return=representation/.test(String(req.headers.prefer ?? ""))) return send(res, 200, matched);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      state[table] = state[table].filter((row) => !matched.includes(row));
      if (/return=representation/.test(String(req.headers.prefer ?? ""))) return send(res, 200, matched);
      res.writeHead(204);
      res.end();
      return;
    }
    return send(res, 405, { message: "method" });
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockPort = mock.address().port;
  const issuer = `http://127.0.0.1:${mockPort}${ISSUER_PATH}`;
  const tokens = new Map();
  async function tokenFor(sub) {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: "k1" })
      .setIssuer(issuer)
      .setAudience("cumulus-cloud")
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    tokens.set(token, sub);
    return token;
  }
  // The previous test's function was SIGKILLed; wait until :8000 is free so /healthz below cannot
  // be answered by the old process.
  await waitForPortFree("http://127.0.0.1:8000/healthz");
  const child = spawn(
    "npx",
    ["--yes", "--prefer-offline", "deno@2.9.6", "run", "--allow-net", "--allow-env", "--no-lock", "supabase/functions/drive/index.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        CUMULUS_AUTH_MODE: authMode,
        CUMULUS_JWKS_URL: `${issuer}/protocol/openid-connect/certs`,
        CUMULUS_JWT_ISSUER: issuer,
        CUMULUS_ANON_KEY: "anon-test",
        CID_ISSUER: issuer,
        CID_AUDIENCES: "cumulus-cloud",
        CUMULUS_REST_URL: `http://127.0.0.1:${mockPort}/rest/v1`,
        CUMULUS_S3_ENDPOINT: `http://127.0.0.1:${mockPort}/s3`,
        CUMULUS_S3_REGION: "local",
        CUMULUS_S3_ACCESS_KEY: "access",
        CUMULUS_S3_SECRET_KEY: "secret",
        CUMULUS_SERVICE_ROLE_KEY: "service-role-test",
        CUMULUS_KMS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
        CUMULUS_SHARE_SECRET: "test-share-secret",
        CUMULUS_PUBLIC_BASE_URL: "https://drive.cumuluscloud.app",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk.toString();
  });
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    mock.closeAllConnections?.();
    mock.close();
    mock.unref();
  });
  const drive = "http://127.0.0.1:8000";
  await waitFor(`${drive}/healthz`, child).catch((error) => {
    throw new Error(`${error.message}\n${logs}`);
  });
  async function call(method, path, token, purpose, body, headers = {}) {
    const response = await fetch(`${drive}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "x-cumulus-purpose": purpose,
        ...(body ? { "content-type": "application/octet-stream" } : {}),
        ...headers,
      },
      body,
    });
    const raw = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, raw, text: raw.toString("utf8") };
  }
  return { state, tokenFor, call, drive, logs: () => logs };

}

function matches(row, params) {
  for (const [key, value] of params) {
    if (key === "select" || key === "order" || key === "limit" || key === "offset" || key === "on_conflict") continue;
    if (value.startsWith("eq.")) {
      if (String(row[key] ?? "") !== value.slice(3)) return false;
    } else if (value === "is.null") {
      if (row[key] != null) return false;
    } else if (value === "is.true") {
      if (row[key] !== true) return false;
    } else if (value === "not.is.null") {
      if (row[key] == null) return false;
    }
  }
  return true;
}

function orderRows(rows, order) {
  if (!order) return rows;
  const columns = order.split(",").map((part) => part.split("."));
  return [...rows].sort((left, right) => {
    for (const [field, direction] of columns) {
      const diff = String(left[field] ?? "").localeCompare(String(right[field] ?? ""));
      if (diff) return direction === "desc" ? -diff : diff;
    }
    return 0;
  });
}

function send(res, status, body) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

async function waitFor(url, child) {
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    if (child.exitCode != null) throw new Error(`Drive function exited ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The function is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Drive function did not answer /healthz");
}

async function waitForPortFree(url) {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${url} is still answering; another Drive function holds the port`);
}
