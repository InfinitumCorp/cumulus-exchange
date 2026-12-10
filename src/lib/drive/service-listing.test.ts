import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-blob-listing-"));
const pgliteDir = await mkdtemp(path.join(tmpdir(), "cumulus-pg-listing-"));

process.env.CUMULUS_BLOB_ROOT = blobRoot;
process.env.CUMULUS_PGLITE_DIR = pgliteDir;
process.env.BETTER_AUTH_SECRET = "drive-listing-secret-value-32-chars";
process.env.CUMULUS_DRIVE_QUOTA_BYTES = "20000";
process.env.CUMULUS_DRIVE_MAX_OBJECT_BYTES = "8000";
process.env.CUMULUS_DRIVE_STALE_MS = "900000";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;
delete process.env.GROK_PROJECT_ID;

test("listing hides files below a trashed folder at any depth; uploads report the stored version", async () => {
  const { auth } = await import("@/lib/auth/server");
  const { getSql } = await import("@/lib/db");
  const { testSessionCookie } = await import("@/lib/drive/test-session");
  const { closeDrive, listObjects, uploadObject } = await import("@/lib/drive/service");
  const { createFolder, createGrant, listFolders, restoreObject, restoreVersion, trashObject } = await import("@/lib/drive/parity");
  await getSql();
  const cookie = await testSessionCookie(auth, "demo.eli@cumuluscloud.app", "Eli");
  const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
  const userId = session?.user?.id;
  assert.ok(userId);

  const put = (name: string, body: string, extra: { folderId?: string | null; versionOf?: string | null } = {}) =>
    uploadObject({
      userId,
      bytes: new TextEncoder().encode(body),
      mediaType: "text/plain",
      displayName: name,
      idempotencyKey: randomUUID(),
      ...extra,
    });

  const top = await createFolder(userId, "Top", null);
  const mid = await createFolder(userId, "Mid", top.id);
  const leaf = await createFolder(userId, "Leaf", mid.id);
  const deep = await put("deep.txt", "deep", { folderId: leaf.id });
  const loose = await put("loose.txt", "loose");
  assert.equal(deep.folderId, leaf.id);

  const names = async (filter: Parameters<typeof listObjects>[1] = {}) =>
    (await listObjects(userId, filter)).map((item) => item.displayName).sort();

  assert.deepEqual(await names(), ["deep.txt", "loose.txt"]);
  assert.deepEqual(await names({ query: "deep" }), ["deep.txt"]);
  assert.deepEqual(await names({ trash: true }), []);

  // Trashing the top folder hides the file two levels below it, in the list, search and folder view.
  await trashObject(userId, top.id);
  assert.deepEqual(await names(), ["loose.txt"]);
  assert.deepEqual(await names({ query: "deep" }), []);
  assert.deepEqual(await names({ rooted: true, folderId: leaf.id }), []);
  assert.deepEqual(await names({ trash: true }), ["deep.txt"]);

  // Folders below the trashed folder are hidden too, and no new folder can be made inside them.
  const folderNames = async (filter: Parameters<typeof listFolders>[1]) =>
    (await listFolders(userId, filter)).map((item) => item.displayName).sort();
  assert.deepEqual(await folderNames({}), []);
  assert.deepEqual(await folderNames({ rooted: true, parentId: mid.id }), []);
  assert.deepEqual(await folderNames({ trash: true }), ["Top"]);
  const notFound = (error: { status?: number }) => error.status === 404;
  await assert.rejects(createFolder(userId, "Inside", leaf.id), notFound);
  // Nor can a file be uploaded there, and nothing below the trashed folder can be shared.
  await assert.rejects(put("hidden.txt", "hidden", { folderId: leaf.id }), notFound);
  await assert.rejects(createGrant({ userId, objectId: deep.id, grantee: "friend@example.com", role: "viewer" }), notFound);
  await assert.rejects(createGrant({ userId, folderId: leaf.id, grantee: "friend@example.com", role: "viewer" }), notFound);
  await assert.rejects(createGrant({ userId, folderId: top.id, grantee: "friend@example.com", role: "viewer" }), notFound);

  await restoreObject(userId, top.id);
  assert.deepEqual(await folderNames({}), ["Leaf", "Mid", "Top"]);
  assert.deepEqual(await folderNames({ rooted: true, parentId: mid.id }), ["Leaf"]);
  assert.deepEqual(await names(), ["deep.txt", "loose.txt"]);
  assert.deepEqual(await names({ rooted: true, folderId: leaf.id }), ["deep.txt"]);
  assert.deepEqual(await names({ rooted: true, folderId: null }), ["loose.txt"]);
  const shared = await createGrant({ userId, folderId: leaf.id, grantee: "friend@example.com", role: "viewer" });
  assert.equal(shared.pending, true);
  await createGrant({ userId, objectId: deep.id, grantee: "friend@example.com", role: "viewer" });
  // A file trashed on its own cannot be shared either.
  await trashObject(userId, loose.id);
  await assert.rejects(createGrant({ userId, objectId: loose.id, grantee: "friend@example.com", role: "viewer" }), notFound);
  await restoreObject(userId, loose.id);

  // A third version reports its real group, number and inherited folder.
  const v2 = await put("deep.txt", "deep v2", { versionOf: deep.id });
  const v3 = await put("deep.txt", "deep v3", { versionOf: v2.id });
  assert.equal(v2.versionGroup, deep.id);
  assert.equal(v2.versionNumber, 2);
  assert.equal(v3.versionGroup, deep.id);
  assert.equal(v3.versionNumber, 3);
  assert.equal(v3.folderId, leaf.id);
  assert.equal(v3.isCurrent, true);
  assert.equal(v3.status, "stored");
  const current = await listObjects(userId, { rooted: true, folderId: leaf.id });
  assert.deepEqual(
    current.map((item) => [item.id, item.versionNumber]),
    [[v3.id, 3]],
  );
  assert.equal(loose.versionNumber, 1);
  assert.equal(loose.versionGroup, loose.id);

  // Restoring a file or folder while a folder above it is still trashed moves it to the top level,
  // so it does not vanish (listings hide everything below a trashed folder).
  const box = await createFolder(userId, "Box", null);
  const inner = await createFolder(userId, "Inner", box.id);
  const boxed = await put("boxed.txt", "boxed", { folderId: inner.id });
  await trashObject(userId, boxed.id);
  await trashObject(userId, inner.id);
  await trashObject(userId, box.id);
  await restoreObject(userId, boxed.id);
  assert.ok((await names({ rooted: true, folderId: null })).includes("boxed.txt"));
  assert.ok(!(await names({ trash: true })).includes("boxed.txt"));
  await restoreObject(userId, inner.id);
  assert.ok((await folderNames({ rooted: true, parentId: null })).includes("Inner"));
  assert.ok(!(await folderNames({ trash: true })).includes("Inner"));
  // An item whose folders are all live keeps its place.
  await trashObject(userId, v3.id);
  await restoreObject(userId, v3.id);
  assert.deepEqual(await names({ rooted: true, folderId: leaf.id }), ["deep.txt"]);

  // Restoring an older version while its folder is trashed also moves it to the top level.
  await trashObject(userId, mid.id);
  await restoreVersion(userId, v2.id);
  const restored = (await listObjects(userId, { rooted: true, folderId: null })).find((item) => item.id === v2.id);
  assert.ok(restored, "restored version is visible at the top level");
  assert.equal(restored.isCurrent, true);
  await restoreObject(userId, mid.id);
  await restoreVersion(userId, v3.id);
  assert.deepEqual(
    (await listObjects(userId, { rooted: true, folderId: leaf.id })).map((item) => item.id),
    [v3.id],
  );

  await closeDrive();
});
