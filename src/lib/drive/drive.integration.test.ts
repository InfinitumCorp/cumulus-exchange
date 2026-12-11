import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-blob-"));
const pgliteDir = await mkdtemp(path.join(tmpdir(), "cumulus-pg-"));
const emailA = "demo.ada@cumuluscloud.app";
const emailB = "demo.bea@cumuluscloud.app";

process.env.CUMULUS_BLOB_ROOT = blobRoot;
process.env.CUMULUS_PGLITE_DIR = pgliteDir;
process.env.BETTER_AUTH_SECRET = "drive-test-secret-value-with-32-plus";
process.env.CUMULUS_DRIVE_QUOTA_BYTES = "1000";
process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "2000";
process.env.CUMULUS_DRIVE_STALE_MS = "900000";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;
delete process.env.GROK_PROJECT_ID;

function textFile(body: string, name: string, key = randomUUID()) {
  return new Request("http://localhost:8080/api/drive/objects", {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      "idempotency-key": key,
      "x-display-name": name,
    },
    body,
  });
}

async function runChild(role: string, id: string, outFile: string, extra: Record<string, string> = {}) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        "./scripts/drive-test-register.mjs",
        "src/lib/drive/persist-cli.ts",
        role,
        id,
        outFile,
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, ...extra },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let err = "";
    child.stderr.on("data", (chunk) => {
      err += String(chunk);
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`persist-cli ${role} exited ${code}: ${err}`));
    });
  });
}

test("filesystem Drive persists, isolates tenants, and enforces quota", async () => {
  const { auth } = await import("@/lib/auth/server");
  const { getSql } = await import("@/lib/db");
  const { readDriveConfig } = await import("@/lib/drive/config");
  const { assertObjectKey } = await import("@/lib/drive/blob-store");
  const {
    closeDrive,
    createShare,
    deleteObject,
    listObjects,
    quotaFor,
    readShared,
    reconcileDrive,
    uploadObject,
  } = await import("@/lib/drive/service");
  const http = await import("@/lib/drive/http");
  const { testSessionCookie } = await import("@/lib/drive/test-session");
  await getSql();

  // People sign in with Cumulus ID; the test stands in for its callback.
  const cookieA = await testSessionCookie(auth, emailA, "Ada");
  const cookieB = await testSessionCookie(auth, emailB, "Bea");

  const anon = await http.postObject(textFile("hello", "note.txt"));
  assert.equal(anon.status, 401);

  const uploaded = await http.postObject(
    new Request("http://localhost:8080/api/drive/objects", {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "text/plain",
        "idempotency-key": randomUUID(),
        "x-display-name": "../../SENTINEL_NAME",
      },
      body: "SENTINEL_CONTENT",
    }),
  );
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const stored = (await uploaded.json()) as { id: string; displayName: string };
  assert.equal(stored.displayName.includes("/"), false);
  assert.equal(stored.displayName.includes(".."), false);

  const listB = await http.getObjects(new Request("http://localhost:8080/api/drive/objects", { headers: { cookie: cookieB } }));
  const listBBody = await listB.text();
  assert.equal(listB.status, 200);
  assert.equal(listBBody.includes(stored.id), false);
  assert.equal(listBBody.includes("SENTINEL_NAME"), false);
  assert.equal(listBBody.includes("SENTINEL_CONTENT"), false);

  const readB = await http.getObject(
    new Request("http://localhost:8080/api/drive/objects/" + stored.id, { headers: { cookie: cookieB } }),
    stored.id,
  );
  const readBBody = await readB.text();
  assert.equal(readB.status, 404);
  assert.equal(readBBody.includes("SENTINEL_CONTENT"), false);

  const deleteB = await http.removeObject(
    new Request("http://localhost:8080/api/drive/objects/" + stored.id, { method: "DELETE", headers: { cookie: cookieB } }),
    stored.id,
  );
  assert.equal(deleteB.status, 404);
  const shareB = await http.postShare(
    new Request("http://localhost:8080/api/drive/objects/" + stored.id + "/shares", {
      method: "POST",
      headers: { cookie: cookieB, "content-type": "application/json" },
      body: JSON.stringify({ consent: true, expiresInSeconds: 3600 }),
    }),
    stored.id,
  );
  assert.equal(shareB.status, 404);

  const readA = await http.getObject(
    new Request("http://localhost:8080/api/drive/objects/" + stored.id, { headers: { cookie: cookieA } }),
    stored.id,
  );
  assert.equal(readA.status, 200);
  assert.equal(await readA.text(), "SENTINEL_CONTENT");

  const noConsent = await http.postShare(
    new Request("http://localhost:8080/share", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ consent: false, expiresInSeconds: 3600 }),
    }),
    stored.id,
  );
  assert.equal(noConsent.status, 400);

  const shared = await http.postShare(
    new Request("http://localhost:8080/share", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ consent: true, expiresInSeconds: 3600 }),
    }),
    stored.id,
  );
  assert.equal(shared.status, 201, await shared.clone().text());
  const share = (await shared.json()) as { id: string; token: string };
  const viaToken = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", {
      headers: { authorization: `Bearer ${share.token}` },
    }),
  );
  assert.equal(viaToken.status, 200);
  assert.equal(await viaToken.text(), "SENTINEL_CONTENT");
  const revoked = await http.removeShare(
    new Request("http://localhost:8080/api/drive/shares/" + share.id, { method: "DELETE", headers: { cookie: cookieA } }),
    share.id,
  );
  assert.equal(revoked.status, 200);
  const afterRevoke = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", {
      headers: { authorization: `Bearer ${share.token}` },
    }),
  );
  assert.equal(afterRevoke.status, 404);

  const expiring = await http.postShare(
    new Request("http://localhost:8080/share", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ consent: true, expiresInSeconds: 60 }),
    }),
    stored.id,
  );
  const expiringBody = (await expiring.json()) as { id: string; token: string };
  const { getPglite } = await import("@/lib/db");
  const pg = await getPglite();
  await pg.query("update drive_share set expires_at = now() - interval '1 minute' where id = $1", [
    expiringBody.id,
  ]);
  const expired = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", {
      headers: { authorization: `Bearer ${expiringBody.token}` },
    }),
  );
  assert.equal(expired.status, 404);

  const sessionA = await auth.api.getSession({ headers: new Headers({ cookie: cookieA }) });
  const userA = sessionA?.user?.id;
  assert.ok(userA);
  const before = await quotaFor(userA);
  const eightHundred = "A".repeat(800);
  const [first, second] = await Promise.all([
    uploadObject({
      userId: userA,
      bytes: new TextEncoder().encode(eightHundred),
      mediaType: "text/plain",
      displayName: "a.txt",
      idempotencyKey: randomUUID(),
    }).then(
      (value) => ({ ok: true as const, value }),
      (err: Error) => ({ ok: false as const, message: err.message }),
    ),
    uploadObject({
      userId: userA,
      bytes: new TextEncoder().encode(eightHundred),
      mediaType: "text/plain",
      displayName: "b.txt",
      idempotencyKey: randomUUID(),
    }).then(
      (value) => ({ ok: true as const, value }),
      (err: Error) => ({ ok: false as const, message: err.message }),
    ),
  ]);
  const wins = [first, second].filter((item) => item.ok);
  assert.equal(wins.length, 1);
  const after = await quotaFor(userA);
  assert.equal(after.bytesStored + after.bytesReserved, before.bytesStored + before.bytesReserved + 800);

  // A file whose next version will fail to store (below).
  const kept = await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("v1"),
    mediaType: "text/plain",
    displayName: "kept.txt",
    idempotencyKey: randomUUID(),
  });
  const held = (await quotaFor(userA)).bytesReserved;
  // Block the next store.put() in a cross-platform way: a read-only directory
  // only blocks writes on POSIX, but a regular file sitting where the blob
  // store's temp directory (.tmp) goes makes mkdir(..., {recursive}) throw on
  // every platform. Earlier uploads may have already created .tmp as a real
  // directory, so replace it either way.
  const tmpPath = path.join(blobRoot, ".tmp");
  await rm(tmpPath, { recursive: true, force: true });
  await writeFile(tmpPath, "");
  const failed = await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("fail-upload"),
    mediaType: "text/plain",
    displayName: "fail.txt",
    idempotencyKey: randomUUID(),
  }).then(
    () => "stored",
    (err: Error) => err.message,
  );
  // A new version that fails to store must leave the earlier version current (listed), not hide the file.
  const failedVersion = await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("v2"),
    mediaType: "text/plain",
    displayName: "kept.txt",
    idempotencyKey: randomUUID(),
    versionOf: kept.id,
  }).then(
    () => "stored",
    (err: Error) => err.message,
  );
  await rm(tmpPath);
  assert.equal(failed, "store_failed");
  assert.equal(failedVersion, "store_failed");
  const keptListed = (await listObjects(userA)).find((item) => item.id === kept.id);
  assert.equal(keptListed?.isCurrent, true, "the earlier version must stay current after a failed new version");
  const released = await quotaFor(userA);
  assert.equal(released.bytesReserved, held);

  // Deleting a file (its current version) deletes every version: earlier versions are never listed
  // on their own, so leaving them stored hid them while they kept counting against quota.
  const beforeVersions = (await quotaFor(userA)).bytesStored;
  const v2 = await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("v2-ok"),
    mediaType: "text/plain",
    displayName: "kept.txt",
    idempotencyKey: randomUUID(),
    versionOf: kept.id,
  });
  assert.equal((await quotaFor(userA)).bytesStored, beforeVersions + 5);
  await deleteObject(userA, v2.id);
  const groupLeft = await pg.query<{ id: string }>(
    "select id from drive_object where (id = $1 or version_group = $1) and status in ('pending', 'stored', 'deleting')",
    [kept.id],
  );
  assert.deepEqual(groupLeft.rows, [], "every version of a deleted file must be deleted");
  assert.equal((await listObjects(userA)).some((item) => item.id === kept.id || item.id === v2.id), false);
  assert.equal((await quotaFor(userA)).bytesStored, beforeVersions - 2, "both versions' bytes are released");

  // A limited share link whose read fails after counting gives the download back.
  const sharedFile = await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("once"),
    mediaType: "text/plain",
    displayName: "once.txt",
    idempotencyKey: randomUUID(),
  });
  const once = await createShare({ userId: userA, objectId: sharedFile.id, consent: true, expiresInSeconds: 600, maxDownloads: 1 });
  const sharedKey = await pg.query<{ object_key: string }>("select object_key from drive_object where id = $1", [sharedFile.id]);
  const sharedPath = path.join(blobRoot, ...sharedKey.rows[0].object_key.split("/"));
  const sharedBytes = await readFile(sharedPath);
  await rm(sharedPath);
  await assert.rejects(readShared(once.token));
  await writeFile(sharedPath, sharedBytes);
  const delivered = await readShared(once.token);
  assert.equal(new TextDecoder().decode(delivered.bytes), "once", "the failed read must not spend the only download");
  await assert.rejects(readShared(once.token), /download_limit/);

  const orphanKey = randomUUID();
  await uploadObject({
    userId: userA,
    bytes: new TextEncoder().encode("orphan-pending"),
    mediaType: "text/plain",
    displayName: "orphan.txt",
    idempotencyKey: orphanKey,
  });
  await pg.query(
    "update drive_object set status = 'pending', stored_at = null, created_at = now() - interval '2 hours' where idempotency_key = $1",
    [orphanKey],
  );
  const orphan = await pg.query<{ id: string; byte_size: number; object_key: string }>(
    "select id, byte_size, object_key from drive_object where idempotency_key = $1",
    [orphanKey],
  );
  const { localBlobStore } = await import("@/lib/drive/local-blob");
  const store = localBlobStore(blobRoot);
  await store.remove(orphan.rows[0].object_key);
  await pg.query(
    "update drive_quota set bytes_stored = bytes_stored - $2, bytes_reserved = bytes_reserved + $2 where owner_user_id = $1",
    [userA, orphan.rows[0].byte_size],
  );
  process.env.CUMULUS_DRIVE_STALE_MS = "1000";
  await reconcileDrive();
  const cleaned = await pg.query<{ status: string }>(
    "select status from drive_object where id = $1",
    [orphan.rows[0].id],
  );
  assert.equal(cleaned.rows[0].status, "aborted");

  await deleteObject(userA, stored.id);
  const gone = await http.getObject(
    new Request("http://localhost:8080/api/drive/objects/" + stored.id, { headers: { cookie: cookieA } }),
    stored.id,
  );
  assert.equal(gone.status, 404);

  assert.throws(() => assertObjectKey("drive/../etc/passwd"));
  const link = path.join(path.dirname(blobRoot), `blob-link-${randomUUID()}`);
  // "junction" creates directory links without admin/Developer Mode on
  // Windows; Node ignores the type argument on POSIX, so this stays portable.
  await symlink(blobRoot, link, "junction");
  process.env.CUMULUS_BLOB_ROOT = link;
  await assert.rejects(readDriveConfig(), /symlink/);
  process.env.CUMULUS_BLOB_ROOT = blobRoot;
  await rm(link);

  const roundtripId = wins[0].ok ? wins[0].value.id : stored.id;
  const outFile = path.join(blobRoot, "roundtrip-out.txt");
  await closeDrive();
  await runChild("read", roundtripId, outFile, {
    CUMULUS_TEST_EMAIL: emailA,
  });
  const round = await readFile(outFile, "utf8");
  assert.equal(round, eightHundred);
});
