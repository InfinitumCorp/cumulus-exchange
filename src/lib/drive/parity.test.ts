import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { sealContent, deriveDriveKey } from "./seal.ts";

const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-blob-parity-"));
const pgliteDir = await mkdtemp(path.join(tmpdir(), "cumulus-pg-parity-"));
const password = "test-password-1";
const emailA = "demo.cara@cumuluscloud.app";
const emailB = "demo.dina@cumuluscloud.app";

process.env.CUMULUS_BLOB_ROOT = blobRoot;
process.env.CUMULUS_PGLITE_DIR = pgliteDir;
process.env.BETTER_AUTH_SECRET = "drive-parity-secret-value-32-chars";
process.env.CUMULUS_DRIVE_QUOTA_BYTES = "20000";
process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "8000";
process.env.CUMULUS_DRIVE_STALE_MS = "900000";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;
delete process.env.GROK_PROJECT_ID;

function authed(url: string, cookie: string, method = "GET", body?: BodyInit, headers: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: { cookie, ...headers },
    body,
  });
}

test("folders, trash, versions, shares, grants, chunks, and sealed files", async () => {
  const { auth } = await import("@/lib/auth/server");
  const { getSql } = await import("@/lib/db");
  const http = await import("@/lib/drive/http");
  const ops = await import("@/lib/drive/http-parity");
  const { closeDrive } = await import("@/lib/drive/service");
  await getSql();
  // Email sign-up is off (Cumulus ID only), so mint test sessions the same way the Drive integration test does.
  const { testSessionCookie } = await import("@/lib/drive/test-session");
  const cookieA = await testSessionCookie(auth, emailA, "Cara");
  const cookieB = await testSessionCookie(auth, emailB, "Dina");

  const folder = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "folder", name: "Photos" })),
  );
  assert.equal(folder.status, 201, await folder.clone().text());
  const folderBody = (await folder.json()) as { id: string };
  const uploaded = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "pixel", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "cat.txt",
      "x-folder-id": folderBody.id,
      "x-preview-class": "image",
    }),
  );
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const file = (await uploaded.json()) as { id: string; previewClass: string | null };
  assert.equal(file.previewClass, "image");

  const root = await http.getObjects(authed("http://localhost:8080/api/drive/objects?folder=", cookieA));
  const rootBody = (await root.json()) as { objects: { id: string }[]; folders: { id: string }[]; quota: { bytesStored: number } };
  assert.equal(rootBody.objects.some((item) => item.id === file.id), false);
  assert.equal(rootBody.folders.some((item) => item.id === folderBody.id), true);
  assert.ok(rootBody.quota.bytesStored > 0);

  const inside = await http.getObjects(authed(`http://localhost:8080/api/drive/objects?folder=${folderBody.id}`, cookieA));
  const insideBody = (await inside.json()) as { objects: { id: string }[] };
  assert.equal(insideBody.objects.some((item) => item.id === file.id), true);

  const photos = await http.getObjects(authed("http://localhost:8080/api/drive/objects?view=photos", cookieA));
  assert.equal(((await photos.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === file.id), true);
  const found = await http.getObjects(authed("http://localhost:8080/api/drive/objects?q=cat", cookieA));
  assert.equal(((await found.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === file.id), true);

  const starred = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "star", id: file.id, starred: true })),
  );
  assert.equal(starred.status, 200);
  const stars = await http.getObjects(authed("http://localhost:8080/api/drive/objects?view=starred", cookieA));
  assert.equal(((await stars.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === file.id), true);

  const revised = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "pixel-2", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "cat.txt",
      "x-version-of": file.id,
      "x-preview-class": "image",
    }),
  );
  assert.equal(revised.status, 201, await revised.clone().text());
  const revision = (await revised.json()) as { id: string };
  // A new version sent without a folder stays where the file is; it must not drop to the root.
  const stillInside = await http.getObjects(authed(`http://localhost:8080/api/drive/objects?folder=${folderBody.id}`, cookieA));
  assert.equal(
    ((await stillInside.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === revision.id),
    true,
    "the new version of cat.txt is still in Photos",
  );

  // A new version cannot be filed into someone else's folder (or a folder that does not exist).
  const ownB = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieB, "POST", "b-one", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "b.txt",
    }),
  );
  assert.equal(ownB.status, 201, await ownB.clone().text());
  const ownBId = ((await ownB.json()) as { id: string }).id;
  for (const target of [folderBody.id, randomUUID()]) {
    const intoForeign = await http.postObject(
      authed("http://localhost:8080/api/drive/objects", cookieB, "POST", "b-two", {
        "content-type": "text/plain",
        "idempotency-key": randomUUID(),
        "x-display-name": "b.txt",
        "x-version-of": ownBId,
        "x-folder-id": target,
      }),
    );
    assert.equal(intoForeign.status, 404, await intoForeign.clone().text());
  }
  const aFolder = await http.getObjects(authed(`http://localhost:8080/api/drive/objects?folder=${folderBody.id}`, cookieA));
  assert.equal(((await aFolder.json()) as { objects: { displayName: string }[] }).objects.some((item) => item.displayName === "b.txt"), false);
  const history = await ops.driveOps(authed(`http://localhost:8080/api/drive/ops?op=versions&id=${revision.id}`, cookieA));
  const versions = ((await history.json()) as { versions: { id: string; isCurrent: boolean }[] }).versions;
  assert.equal(versions.length, 2);
  assert.equal(versions.some((item) => item.id === file.id && item.isCurrent === false), true);
  const restored = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "restore-version", id: file.id })),
  );
  assert.equal(restored.status, 200);
  const current = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${file.id}`, cookieA), file.id);
  assert.equal(await current.text(), "pixel");

  const trashed = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "trash", id: file.id })),
  );
  assert.equal(trashed.status, 200);
  const active = await http.getObjects(authed("http://localhost:8080/api/drive/objects", cookieA));
  assert.equal(((await active.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === file.id), false);
  const trash = await http.getObjects(authed("http://localhost:8080/api/drive/objects?view=trash", cookieA));
  assert.equal(((await trash.json()) as { objects: { id: string }[] }).objects.some((item) => item.id === file.id), true);
  const back = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "restore", id: file.id })),
  );
  assert.equal(back.status, 200);

  const shared = await http.postShare(
    authed(
      "http://localhost:8080/api/drive/objects/" + file.id + "/shares",
      cookieA,
      "POST",
      JSON.stringify({ consent: true, expiresInSeconds: 3600, password: "share-secret", maxDownloads: 1 }),
      { "content-type": "application/json" },
    ),
    file.id,
  );
  assert.equal(shared.status, 201, await shared.clone().text());
  const share = (await shared.json()) as { token: string; hasPassword: boolean; maxDownloads: number };
  assert.equal(share.hasPassword, true);
  assert.equal(share.maxDownloads, 1);
  const denied = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${share.token}` } }),
  );
  assert.equal(denied.status, 401);
  const allowed = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", {
      headers: { authorization: `Bearer ${share.token}`, "x-share-password": "share-secret" },
    }),
  );
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), "pixel");
  const limited = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", {
      headers: { authorization: `Bearer ${share.token}`, "x-share-password": "share-secret" },
    }),
  );
  assert.equal(limited.status, 403);

  // Concurrent downloads cannot overrun the limit.
  const twiceRes = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600, maxDownloads: 2 })),
    file.id,
  );
  assert.equal(twiceRes.status, 201, await twiceRes.clone().text());
  const twice = ((await twiceRes.json()) as { token: string }).token;
  const burst = await Promise.all(
    Array.from({ length: 6 }, () =>
      http.getShared(new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${twice}` } })),
    ),
  );
  assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 403, 403, 403, 403]);

  // A file keeps at most 20 versions: the 21st upload as a version is refused.
  const postVersion = (versionOf: string | null, n: number) =>
    http.postObject(
      authed("http://localhost:8080/api/drive/objects", cookieA, "POST", `v${n}`, {
        "content-type": "text/plain",
        "idempotency-key": randomUUID(),
        "x-display-name": "versions.txt",
        ...(versionOf ? { "x-version-of": versionOf } : {}),
      }),
    );
  const v1 = await postVersion(null, 1);
  assert.equal(v1.status, 201, await v1.clone().text());
  let latest = ((await v1.json()) as { id: string }).id;
  for (let n = 2; n <= 20; n++) {
    const next = await postVersion(latest, n);
    assert.equal(next.status, 201, `version ${n}: ${await next.clone().text()}`);
    latest = ((await next.json()) as { id: string }).id;
  }
  assert.equal((await postVersion(latest, 21)).status, 409);

  // Wrong share-password guesses are limited per link.
  const guardedRes = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600, password: "right-one" })),
    file.id,
  );
  assert.equal(guardedRes.status, 201, await guardedRes.clone().text());
  const guarded = ((await guardedRes.json()) as { token: string }).token;
  const tryPassword = async (pw: string) =>
    (await http.getShared(new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${guarded}`, "x-share-password": pw } }))).status;
  for (let i = 0; i < 10; i++) assert.equal(await tryPassword(`wrong-${i}`), 401);
  assert.equal(await tryPassword("right-one"), 429);

  // A burst of parallel guesses cannot get more than the limit's worth of tries.
  const burstRes = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600, password: "right-two" })),
    file.id,
  );
  assert.equal(burstRes.status, 201, await burstRes.clone().text());
  const burstToken = ((await burstRes.json()) as { token: string }).token;
  const guesses = await Promise.all(
    Array.from({ length: 20 }, async (_, i) =>
      (await http.getShared(new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${burstToken}`, "x-share-password": `bad-${i}` } }))).status,
    ),
  );
  assert.ok(guesses.filter((status) => status === 401).length <= 10, `guesses: ${guesses.join(",")}`);
  assert.equal(guesses.filter((status) => status === 429).length >= 10, true, `guesses: ${guesses.join(",")}`);

  // A password that is not text is refused, not dropped into an unprotected link.
  const numericPassword = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600, password: 12345678 })),
    file.id,
  );
  assert.equal(numericPassword.status, 400, await numericPassword.clone().text());

  const identity = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "identity", cid: "cid_cara" })),
  );
  assert.equal(identity.status, 200);
  const uuidIdentity = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "identity", cid: "cid_11111111-2222-4333-8444-555555555555" }),
    ),
  );
  assert.equal(uuidIdentity.status, 200, await uuidIdentity.clone().text());
  // A cid is not up for grabs: another person's claim is refused, and a cid verified
  // by Cumulus://ID belongs to that person only.
  const identityOp = (cookie: string, cid: string) =>
    ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookie, "POST", JSON.stringify({ op: "identity", cid })));
  assert.equal((await identityOp(cookieB, "cid_11111111-2222-4333-8444-555555555555")).status, 409);
  const { getPglite } = await import("@/lib/db");
  const pglite = await getPglite();
  const userB = await pglite.query<{ id: string }>(`select "id" from "user" where "email" = $1`, [emailB]);
  await pglite.query(
    `insert into "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt")
     values ($1, 'cid_dina_verified', 'cumulus-id', $2, now(), now())`,
    [randomUUID(), userB.rows[0]!.id],
  );
  assert.equal((await identityOp(cookieA, "cid_dina_verified")).status, 409);
  assert.equal((await identityOp(cookieB, "cid_not_dina")).status, 403);
  assert.equal((await identityOp(cookieB, "cid_dina_verified")).status, 200);
  const grant = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "grant", objectId: file.id, grantee: "cid_cara_missing", role: "viewer" }),
    ),
  );
  assert.equal(grant.status, 201);
  const invite = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "grant", objectId: revision.id, grantee: emailB, role: "editor" }),
    ),
  );
  assert.equal(invite.status, 201, await invite.clone().text());
  const sharedList = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=shared", cookieB));
  const grants = ((await sharedList.json()) as { grants: { objectId: string; role: string }[] }).grants;
  assert.equal(grants.some((item) => item.objectId === revision.id && item.role === "editor"), true);
  const viaGrant = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${revision.id}`, cookieB), revision.id);
  assert.equal(viaGrant.status, 200);
  const editor = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieB,
      "POST",
      JSON.stringify({
        op: "editor-version",
        objectId: revision.id,
        bytesBase64: Buffer.from("pixel-3").toString("base64"),
        mediaType: "text/plain",
        displayName: "cat.txt",
        idempotencyKey: randomUUID(),
        previewClass: "text",
      }),
    ),
  );
  assert.equal(editor.status, 201, await editor.clone().text());
  const stranger = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieB, "POST", JSON.stringify({ op: "trash", id: file.id })),
  );
  assert.equal(stranger.status, 404);

  const chunk = "hello-chunks";
  const begun = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({
        op: "upload-begin",
        mediaType: "text/plain",
        displayName: "chunk.txt",
        totalBytes: chunk.length,
        partSize: 6,
        idempotencyKey: randomUUID(),
        previewClass: "text",
      }),
    ),
  );
  assert.equal(begun.status, 201, await begun.clone().text());
  const upload = (await begun.json()) as { uploadId: string; partsExpected: number };
  // A part size whose base64 cannot fit the ops body cap is refused up front (it used to take an
  // open-upload slot and then 413 every part), and ids that are not strings are a 400, not "no id".
  const opsAsA = (body: Record<string, unknown>) =>
    ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify(body)));
  const hugePart = await opsAsA({
    op: "upload-begin",
    mediaType: "text/plain",
    displayName: "big.txt",
    totalBytes: 2 * 1024 * 1024,
    partSize: 2 * 1024 * 1024,
    idempotencyKey: randomUUID(),
  });
  assert.equal(hugePart.status, 400, await hugePart.clone().text());
  assert.equal(((await hugePart.json()) as { error: string }).error, "bad_upload");
  for (const body of [
    { op: "upload-begin", mediaType: "text/plain", displayName: "v.txt", totalBytes: 4, partSize: 4, idempotencyKey: randomUUID(), versionOf: 123 },
    { op: "upload-begin", mediaType: "text/plain", displayName: "f.txt", totalBytes: 4, partSize: 4, idempotencyKey: randomUUID(), folderId: ["x"] },
    { op: "folder", name: "nested", parentId: { id: "x" } },
    { op: "grant", objectId: 7, grantee: "b@example.com", role: "viewer" },
  ]) {
    const refused = await opsAsA(body);
    assert.equal(refused.status, 400, `${JSON.stringify(body)} -> ${await refused.clone().text()}`);
    assert.equal(((await refused.json()) as { error: string }).error, "bad_field");
  }
  // A folder or file that is not the uploader's own live one is refused at begin, not after every part.
  for (const target of [{ folderId: randomUUID() }, { versionOf: randomUUID() }]) {
    const wrongTarget = await opsAsA({ op: "upload-begin", mediaType: "text/plain", displayName: "t.txt", totalBytes: 4, partSize: 4, idempotencyKey: randomUUID(), ...target });
    assert.equal(wrongTarget.status, 404, `${JSON.stringify(target)} -> ${await wrongTarget.clone().text()}`);
  }
  assert.equal(upload.partsExpected, 2);
  for (const [index, part] of ["hello-", "chunks"].entries()) {
    const written = await ops.driveOps(
      authed(
        "http://localhost:8080/api/drive/ops",
        cookieA,
        "POST",
        JSON.stringify({
          op: "upload-part",
          uploadId: upload.uploadId,
          partNumber: index + 1,
          bytesBase64: Buffer.from(part).toString("base64"),
        }),
      ),
    );
    assert.equal(written.status, 200, await written.clone().text());
  }
  // Resending a part replaces it and does not leave the earlier bytes on disk.
  const blobCount = async () => (await readdir(blobRoot, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
  const filesBefore = await blobCount();
  const resent = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "upload-part", uploadId: upload.uploadId, partNumber: 1, bytesBase64: Buffer.from("HELLO-").toString("base64") }),
    ),
  );
  assert.equal(resent.status, 200, await resent.clone().text());
  assert.equal(await blobCount(), filesBefore, "replaced part must be removed from disk");
  // The same part sent twice at once: one replaces the other and only one blob stays on disk.
  await Promise.all(
    ["HELLO-", "HELLO-"].map((part) =>
      opsAsA({ op: "upload-part", uploadId: upload.uploadId, partNumber: 1, bytesBase64: Buffer.from(part).toString("base64") }),
    ),
  );
  assert.equal(await blobCount(), filesBefore, "concurrent resends of one part must leave one blob");
  // Unfinished uploads per person are capped (B starts fresh): 16 open, the 17th is refused.
  const beginAsB = () =>
    ops.driveOps(
      authed(
        "http://localhost:8080/api/drive/ops",
        cookieB,
        "POST",
        JSON.stringify({ op: "upload-begin", mediaType: "text/plain", displayName: "x.txt", totalBytes: 10, partSize: 5, idempotencyKey: randomUUID() }),
      ),
    );
  const openedByB: string[] = [];
  for (let i = 0; i < 16; i++) {
    const begun = await beginAsB();
    assert.equal(begun.status, 201);
    openedByB.push(((await begun.json()) as { uploadId: string }).uploadId);
  }
  assert.equal((await beginAsB()).status, 429);
  // Abandoned uploads are reaped: a day later B's next begin aborts them and removes their parts from disk.
  const partByB = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieB,
      "POST",
      JSON.stringify({ op: "upload-part", uploadId: openedByB[0], partNumber: 1, bytesBase64: Buffer.from("abcde").toString("base64") }),
    ),
  );
  assert.equal(partByB.status, 200, await partByB.clone().text());
  const pgStale = pglite;
  const blobsWithPart = await blobCount();
  await pgStale.query("update drive_upload set created_at = now() - interval '2 days' where id = any($1::text[])", [openedByB]);
  assert.equal((await beginAsB()).status, 201, "a day later the abandoned uploads no longer block new ones");
  const reaped = await pgStale.query<{ status: string }>("select status from drive_upload where id = any($1::text[])", [openedByB]);
  assert.deepEqual([...new Set(reaped.rows.map((row) => row.status))], ["aborted"]);
  const leftParts = await pgStale.query("select 1 from drive_upload_part where upload_id = any($1::text[])", [openedByB]);
  assert.equal(leftParts.rows.length, 0);
  assert.equal(await blobCount(), blobsWithPart - 1, "an abandoned upload's part must be removed from disk");
  const completed = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "upload-complete", uploadId: upload.uploadId })),
  );
  assert.equal(completed.status, 201, await completed.clone().text());
  const chunked = (await completed.json()) as { id: string };
  const chunkBody = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${chunked.id}`, cookieA), chunked.id);
  assert.equal(await chunkBody.text(), "HELLO-chunks");

  // A non-Latin file name downloads (header values must be bytes; the real name goes in filename*).
  const ruOp = (body: Record<string, unknown>) =>
    ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify(body)));
  const ruBegin = await ruOp({ op: "upload-begin", mediaType: "text/plain", displayName: "отчёт (1).txt", totalBytes: 2, partSize: 2, idempotencyKey: randomUUID() });
  assert.equal(ruBegin.status, 201, await ruBegin.clone().text());
  const ruUpload = (await ruBegin.json()) as { uploadId: string };
  assert.equal((await ruOp({ op: "upload-part", uploadId: ruUpload.uploadId, partNumber: 1, bytesBase64: Buffer.from("ok").toString("base64") })).status, 200);
  const ruDone = await ruOp({ op: "upload-complete", uploadId: ruUpload.uploadId });
  assert.equal(ruDone.status, 201, await ruDone.clone().text());
  const ruId = ((await ruDone.json()) as { id: string }).id;
  const ruGet = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${ruId}`, cookieA), ruId);
  assert.equal(ruGet.status, 200, await ruGet.clone().text());
  const disposition = ruGet.headers.get("content-disposition") ?? "";
  assert.match(disposition, /^attachment; filename="[ -~]+"; filename\*=UTF-8''/);
  assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), "отчёт (1).txt");
  // The console sends the name percent-encoded (X-Display-Name-Encoding: uri); the label is stored decoded.
  const encodedPost = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "hi", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": encodeURIComponent("заметка.txt"),
      "x-display-name-encoding": "uri",
    }),
  );
  assert.equal(encodedPost.status, 201, await encodedPost.clone().text());
  assert.equal(((await encodedPost.json()) as { displayName: string }).displayName, "заметка.txt");
  const badEncoding = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "hi", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "%E0%A4%A",
      "x-display-name-encoding": "uri",
    }),
  );
  assert.equal(badEncoding.status, 400);

  const key = await deriveDriveKey(password, emailA, 1_000);
  const sealed = await sealContent(key, new TextEncoder().encode("sealed-body"));
  const sealedName = "cmls1." + "A".repeat(20);
  const sealedUpload = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", Buffer.from(sealed), {
      "content-type": "application/vnd.cumulus.sealed",
      "idempotency-key": randomUUID(),
      "x-display-name": sealedName,
      "x-preview-class": "text",
    }),
  );
  assert.equal(sealedUpload.status, 201, await sealedUpload.clone().text());
  const sealedId = ((await sealedUpload.json()) as { id: string; displayName: string }).id;
  const sealedRead = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${sealedId}`, cookieA), sealedId);
  assert.equal(sealedRead.headers.get("content-type"), "application/vnd.cumulus.sealed");
  const rejected = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "not-a-seal", {
      "content-type": "application/vnd.cumulus.sealed",
      "idempotency-key": randomUUID(),
      "x-display-name": "bad.seal",
    }),
  );
  assert.equal(rejected.status, 415);

  const handoff = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "mail", objectId: chunked.id, consent: true, expiresInSeconds: 3600 }),
    ),
  );
  const handoffBody = (await handoff.json()) as { status: string; channel: string; share: { token: string } };
  assert.equal(handoff.status, 201);
  assert.equal(handoffBody.status, "deferred");
  assert.equal(handoffBody.channel, "cumulus-mail");
  const handed = await http.getShared(
    new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${handoffBody.share.token}` } }),
  );
  assert.equal(handed.status, 200);

  // Share links stop serving while the file, or its folder, is in the trash.
  const linkRes = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600 })),
    file.id,
  );
  assert.equal(linkRes.status, 201, await linkRes.clone().text());
  const link = ((await linkRes.json()) as { token: string }).token;
  const fetchLink = async () =>
    (await http.getShared(new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${link}` } }))).status;
  const op = (body: Record<string, unknown>) =>
    ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify(body)));
  assert.equal(await fetchLink(), 200);
  assert.equal((await op({ op: "trash", id: file.id })).status, 200);
  assert.equal(await fetchLink(), 404, "trashed file must not serve its link");
  // Nor can a new link be made for it while it is there (the cloud planes refuse this too).
  const newLink = async () =>
    (
      await http.postShare(
        authed(`http://localhost:8080/api/drive/objects/${file.id}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600 })),
        file.id,
      )
    ).status;
  assert.equal(await newLink(), 404, "no new link for a trashed file");
  assert.equal((await op({ op: "restore", id: file.id })).status, 200);
  assert.equal(await fetchLink(), 200);
  assert.equal((await op({ op: "trash", id: folderBody.id })).status, 200);
  assert.equal(await fetchLink(), 404, "file in a trashed folder must not serve its link");
  assert.equal(await newLink(), 404, "no new link for a file in a trashed folder");
  assert.equal((await op({ op: "restore", id: folderBody.id })).status, 200);
  assert.equal(await fetchLink(), 200);

  const security = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=security", cookieA));
  const securityBody = (await security.json()) as { twoFactor: string; sync: { status: string }; authority: string };
  assert.equal(securityBody.twoFactor, "deferred");
  assert.equal(securityBody.authority, "id.cumuluscloud.app");
  assert.equal(securityBody.sync.status, "deferred");
  const sessions = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", cookieA));
  const sessionBody = (await sessions.json()) as { sessions: { id: string; token?: string }[] };
  assert.ok(sessionBody.sessions.length > 0);
  assert.equal("token" in sessionBody.sessions[0], false);

  // Malformed or non-object JSON bodies are 400s, never 500s.
  for (const raw of ["{bad", "null", "[1]", "7"]) {
    const res = await ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", raw));
    assert.equal(res.status, 400, `ops body ${raw}`);
    const share = await http.postShare(authed("http://localhost:8080/api/drive/objects/x/shares", cookieA, "POST", raw), file.id);
    assert.equal(share.status, 400, `share body ${raw}`);
  }

  // Revoke a second session of A: B cannot touch it, a blank id is rejected, A can.
  const secondCookie = await testSessionCookie(auth, emailA, "Cara");
  // The second device also holds the signed session_data cache cookie /get-session hands out.
  const gotSession = await auth.handler(new Request("http://localhost:8080/api/auth/get-session", { headers: { cookie: secondCookie } }));
  const cacheCookie = gotSession.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .find((pair) => pair.includes("session_data="));
  assert.ok(cacheCookie, "get-session issues the session_data cache cookie");
  const secondDevice = `${secondCookie}; ${cacheCookie}`;
  assert.equal((await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", secondDevice))).status, 200);
  const beforeRevoke = (await (
    await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", cookieA))
  ).json()) as { sessions: { id: string; current: boolean }[] };
  const other = beforeRevoke.sessions.find((s) => !s.current);
  assert.ok(other, "a second, non-current session exists");
  const revokeBody = (id: string) => JSON.stringify({ op: "revoke-session", id });
  const crossRevoke = await ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieB, "POST", revokeBody(other.id)));
  assert.equal(crossRevoke.status, 404);
  const blankRevoke = await ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", revokeBody("")));
  assert.equal(blankRevoke.status, 400);
  const ownRevoke = await ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", revokeBody(other.id)));
  assert.equal(ownRevoke.status, 200, await ownRevoke.clone().text());
  const afterRevoke = (await (
    await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", cookieA))
  ).json()) as { sessions: { id: string }[] };
  assert.equal(afterRevoke.sessions.some((s) => s.id === other.id), false);
  // Revoked means revoked now: the cached session_data cookie must not keep the device in for 5 minutes.
  const revokedDevice = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", secondDevice));
  assert.equal(revokedDevice.status, 401, "a revoked session is refused even with a fresh session_data cookie");

  const audit = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=audit", cookieA));
  const events = ((await audit.json()) as { events: { action: string }[] }).events;
  assert.equal(events.some((event) => event.action === "upload_stored"), true);
  assert.equal(events.some((event) => event.action === "mail_handoff"), true);

  // Purge a folder that holds a live file and a grant shared with someone
  // else: the purge must unlink the child object's folder_id and delete the
  // folder grant so the folder row itself can be dropped (previously an FK
  // violation made the purge fail).
  const purgeFolder = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "folder", name: "PurgeMe" })),
  );
  assert.equal(purgeFolder.status, 201, await purgeFolder.clone().text());
  const purgeFolderId = ((await purgeFolder.json()) as { id: string }).id;
  const purgeFile = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "purge-body", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "purge.txt",
      "x-folder-id": purgeFolderId,
      "x-preview-class": "text",
    }),
  );
  assert.equal(purgeFile.status, 201, await purgeFile.clone().text());
  const purgeFileId = ((await purgeFile.json()) as { id: string }).id;
  const folderGrant = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "grant", folderId: purgeFolderId, grantee: emailB, role: "viewer" }),
    ),
  );
  assert.equal(folderGrant.status, 201, await folderGrant.clone().text());

  // A folder grant stops reaching the file while the owner has the folder in the trash.
  const readAsB = async () =>
    (await http.getObject(authed(`http://localhost:8080/api/drive/objects/${purgeFileId}`, cookieB), purgeFileId)).status;
  const opA = (body: Record<string, unknown>) =>
    ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify(body)));
  assert.equal(await readAsB(), 200);
  assert.equal((await opA({ op: "trash", id: purgeFolderId })).status, 200);
  assert.equal(await readAsB(), 404, "grantee must not read a file in a trashed folder");
  const sharedFolderIds = async () =>
    (
      (await (await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=shared", cookieB))).json()) as {
        grants: { folderId: string | null }[];
      }
    ).grants.map((item) => item.folderId);
  assert.equal((await sharedFolderIds()).includes(purgeFolderId), false, "trashed folder must leave Shared with me");
  assert.equal((await opA({ op: "restore", id: purgeFolderId })).status, 200);
  assert.equal(await readAsB(), 200);
  assert.equal((await sharedFolderIds()).includes(purgeFolderId), true);

  // A stranger cannot purge someone else's folder.
  const strangerPurge = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieB, "POST", JSON.stringify({ op: "purge", id: purgeFolderId })),
  );
  assert.equal(strangerPurge.status, 404);

  // A subfolder holding a file goes with its parent.
  const childFolder = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "folder", name: "Inner", parentId: purgeFolderId })),
  );
  assert.equal(childFolder.status, 201, await childFolder.clone().text());
  const childFolderId = ((await childFolder.json()) as { id: string }).id;
  const childFile = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "inner-body", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "inner.txt",
      "x-folder-id": childFolderId,
    }),
  );
  assert.equal(childFile.status, 201, await childFile.clone().text());
  const childFileId = ((await childFile.json()) as { id: string }).id;
  // Trashing the grandparent folder hides the file's share link too.
  const innerLinkRes = await http.postShare(
    authed(`http://localhost:8080/api/drive/objects/${childFileId}/shares`, cookieA, "POST", JSON.stringify({ consent: true, expiresInSeconds: 3600 })),
    childFileId,
  );
  assert.equal(innerLinkRes.status, 201, await innerLinkRes.clone().text());
  const innerLink = ((await innerLinkRes.json()) as { token: string }).token;
  const fetchInner = async () =>
    (await http.getShared(new Request("http://localhost:8080/api/drive/shared", { headers: { authorization: `Bearer ${innerLink}` } }))).status;
  assert.equal(await fetchInner(), 200);
  assert.equal((await opA({ op: "trash", id: purgeFolderId })).status, 200);
  assert.equal(await fetchInner(), 404, "file under a trashed ancestor must not serve its link");
  assert.equal((await opA({ op: "restore", id: purgeFolderId })).status, 200);
  assert.equal(await fetchInner(), 200);

  // An editor cannot add a version to a file while an ancestor folder is in the trash.
  assert.equal((await opA({ op: "grant", folderId: childFolderId, grantee: emailB, role: "editor" })).status, 201);
  const editInner = async () =>
    (
      await ops.driveOps(
        authed(
          "http://localhost:8080/api/drive/ops",
          cookieB,
          "POST",
          JSON.stringify({
            op: "editor-version",
            objectId: childFileId,
            bytesBase64: Buffer.from("inner-2").toString("base64"),
            mediaType: "text/plain",
            displayName: "inner.txt",
            idempotencyKey: randomUUID(),
          }),
        ),
      )
    ).status;
  assert.equal((await opA({ op: "trash", id: purgeFolderId })).status, 200);
  assert.equal(await editInner(), 404, "editor must not version a file under a trashed ancestor");
  assert.equal((await opA({ op: "restore", id: purgeFolderId })).status, 200);
  assert.equal(await editInner(), 201);
  // File bytes must be exact base64 text: a missing field, an object or junk characters would
  // otherwise store an empty or garbled version.
  for (const bytesBase64 of [undefined, { a: 1 }, 42, "aW5u*ZXI=", "aW5uZXI"]) {
    const bad = await ops.driveOps(
      authed(
        "http://localhost:8080/api/drive/ops",
        cookieB,
        "POST",
        JSON.stringify({ op: "editor-version", objectId: childFileId, bytesBase64, mediaType: "text/plain", displayName: "inner.txt", idempotencyKey: randomUUID() }),
      ),
    );
    assert.equal(bad.status, 400, `bytesBase64 ${JSON.stringify(bytesBase64)}`);
    assert.equal(((await bad.json()) as { error: string }).error, "bad_bytes");
  }

  // Text fields must be JSON strings: String() used to store {} as a folder named "[object Object]".
  for (const body of [
    { op: "folder", name: { a: 1 } },
    { op: "folder", name: 123 },
    { op: "folder", name: ["x", "y"] },
    { op: "trash", id: [childFileId] },
    { op: "identity", cid: true },
    { op: "editor-version", objectId: childFileId, bytesBase64: Buffer.from("x").toString("base64"), displayName: { n: 1 }, idempotencyKey: randomUUID() },
  ]) {
    const bad = await ops.driveOps(authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify(body)));
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal(((await bad.json()) as { error: string }).error, "bad_field");
  }
  const afterBadFields = (await (await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=folders", cookieA))).json()) as {
    folders: Array<{ displayName: string }>;
  };
  assert.ok(!afterBadFields.folders.some((f) => f.displayName === "[object Object]" || f.displayName === "123"));

  const purged = await ops.driveOps(
    authed("http://localhost:8080/api/drive/ops", cookieA, "POST", JSON.stringify({ op: "purge", id: purgeFolderId })),
  );
  assert.equal(purged.status, 200, await purged.clone().text());
  const foldersList = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=folders", cookieA));
  const folderList = ((await foldersList.json()) as { folders: { id: string }[] }).folders;
  assert.equal(folderList.some((item) => item.id === purgeFolderId), false);
  const purgedFile = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${purgeFileId}`, cookieA), purgeFileId);
  assert.equal(purgedFile.status, 404);
  const sharedAfterPurge = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=shared", cookieB));
  const grantsAfterPurge = ((await sharedAfterPurge.json()) as { grants: { folderId: string | null }[] }).grants;
  assert.equal(grantsAfterPurge.some((item) => item.folderId === purgeFolderId), false);
  const innerList = await ops.driveOps(authed(`http://localhost:8080/api/drive/ops?op=folders&parent=${purgeFolderId}`, cookieA));
  assert.equal(((await innerList.json()) as { folders: { id: string }[] }).folders.some((item) => item.id === childFolderId), false);
  const innerFile = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${childFileId}`, cookieA), childFileId);
  assert.equal(innerFile.status, 404);

  // A grant to an email typed with capitals, made before that person has an account, reaches them
  // once they sign in with the same address in lower case (email addresses are case-insensitive).
  const pendingFile = await http.postObject(
    authed("http://localhost:8080/api/drive/objects", cookieA, "POST", "pending-body", {
      "content-type": "text/plain",
      "idempotency-key": randomUUID(),
      "x-display-name": "pending.txt",
    }),
  );
  assert.equal(pendingFile.status, 201, await pendingFile.clone().text());
  const pendingFileId = ((await pendingFile.json()) as { id: string }).id;
  const pendingGrant = await ops.driveOps(
    authed(
      "http://localhost:8080/api/drive/ops",
      cookieA,
      "POST",
      JSON.stringify({ op: "grant", objectId: pendingFileId, grantee: "Demo.Erin@CumulusCloud.app", role: "viewer" }),
    ),
  );
  assert.equal(pendingGrant.status, 201, await pendingGrant.clone().text());
  assert.equal(((await pendingGrant.json()) as { pending: boolean }).pending, true);
  const cookieE = await testSessionCookie(auth, "demo.erin@cumuluscloud.app", "Erin");
  const asErin = await http.getObject(authed(`http://localhost:8080/api/drive/objects/${pendingFileId}`, cookieE), pendingFileId);
  assert.equal(asErin.status, 200, "pending email grant must match case-insensitively");
  const erinShared = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=shared", cookieE));
  const erinGrants = ((await erinShared.json()) as { grants: { objectId: string | null }[] }).grants;
  assert.equal(erinGrants.some((item) => item.objectId === pendingFileId), true);

  // JSON op bodies are capped by bytes, also when streamed without a content-length.
  const chunkedBig = new Request("http://localhost:8080/api/drive/ops", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"pad":"${"a".repeat(100_000)}"}`));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  await assert.rejects(http.readJsonObject(chunkedBig, 65_536), (err: { status?: number }) => err.status === 413);
  const multibyte = new Request("http://localhost:8080/x", { method: "POST", body: `{"t":"${"ж".repeat(40_000)}"}` });
  multibyte.headers.delete("content-length");
  await assert.rejects(http.readJsonObject(multibyte, 65_536), (err: { status?: number }) => err.status === 413);
  assert.deepEqual(await http.readJsonObject(new Request("http://localhost:8080/x", { method: "POST", body: '{"ok":"да"}' }), 65_536), { ok: "да" });

  // A malformed session-like cookie next to the real one does not turn the sessions list into a 500.
  const withJunk = await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", `x.session_token=%E0%A4%A; ${cookieA}`));
  assert.equal(withJunk.status, 200, await withJunk.clone().text());
  // The signed cookie (<token>.<signature>) marks exactly one session as current,
  // and a look-alike session cookie from another app cannot claim that flag.
  const currentCount = async (cookie: string) =>
    ((await (await ops.driveOps(authed("http://localhost:8080/api/drive/ops?op=sessions", cookie))).json()) as {
      sessions: { current: boolean }[];
    }).sessions.filter((s) => s.current).length;
  assert.equal(await currentCount(cookieA), 1, "own signed session cookie is the current session");
  assert.equal(await currentCount(`x.session_token=%E0%A4%A; ${cookieA}`), 1);
  const lookAlike = `other-app.session_token=${cookieA.slice(cookieA.indexOf("=") + 1)}`;
  const { sessionToken } = ops;
  assert.equal(sessionToken(lookAlike), null, "look-alike cookie names are ignored");
  assert.equal(sessionToken(`${lookAlike}; ${cookieA}`), decodeURIComponent(cookieA.slice(cookieA.indexOf("=") + 1)).split(".")[0]);
  assert.equal(sessionToken(null), null);
  assert.equal(sessionToken("__Host-grok-auth.session_token="), null);

  await closeDrive();
});
