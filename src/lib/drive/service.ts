import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { closeDb, getPglite, getSql } from "@/lib/db";
import { newObjectKey, type BlobStore } from "@/lib/drive/blob-store";
import { readDriveConfig, type DriveConfig } from "@/lib/drive/config";
import { DriveError } from "@/lib/drive/errors";
import { localBlobStore, prepareBlobRoot } from "@/lib/drive/local-blob";
import { isAllowedType, magicMatches, type AllowedType } from "@/lib/drive/magic";
import { isPreviewClass } from "@/lib/drive/preview-class";

type Row = Record<string, unknown>;

interface Queryable {
  query<T = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

interface ObjectRow {
  id: string;
  owner_user_id: string;
  byte_size: number;
  media_type: string;
  sha256: string;
  display_name: string;
  object_key: string;
  status: string;
  idempotency_key: string;
  created_at: string | Date;
  stored_at?: string | Date | null;
  folder_id?: string | null;
  trashed_at?: string | Date | null;
  starred?: boolean;
  version_group?: string | null;
  version_number?: number;
  is_current?: boolean;
  preview_class?: string | null;
}

interface Ready {
  config: DriveConfig;
  store: BlobStore;
}

let readyPromise: Promise<Ready> | null = null;

async function ready(): Promise<Ready> {
  readyPromise ??= loadReady().catch((err) => {
    readyPromise = null;
    throw err;
  });
  return readyPromise;
}

async function loadReady(): Promise<Ready> {
  const config = await readDriveConfig();
  const root = await prepareBlobRoot(config.blobRoot);
  await getSql();
  return { config, store: localBlobStore(root) };
}

async function database(): Promise<Queryable & { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> }> {
  await getSql();
  return getPglite();
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function audit(
  db: Queryable,
  actor: string,
  action: string,
  objectId: string | null,
  shareId: string | null,
) {
  await db.query(
    "insert into drive_audit (id, actor_user_id, action, object_id, share_id) values ($1, $2, $3, $4, $5)",
    [randomUUID(), actor, action, objectId, shareId],
  );
}

async function ensureQuota(db: Queryable, userId: string, quota: number) {
  await db.query(
    `insert into drive_quota (owner_user_id, byte_quota)
     values ($1, $2)
     on conflict (owner_user_id) do update
     set byte_quota = greatest(drive_quota.bytes_reserved + drive_quota.bytes_stored, excluded.byte_quota)`,
    [userId, quota],
  );
}

/**
 * An upload that becomes 'aborted' may have been a new version: placeObject already marked
 * the earlier versions not current. Hand "current" back to the newest stored version, or the
 * whole file would vanish from every listing although its earlier versions are intact.
 */
async function reinstateCurrentVersion(tx: Queryable, objectId: string) {
  const row = await tx.query<{ owner_user_id: string; version_group: string | null }>(
    "update drive_object set is_current = false where id = $1 returning owner_user_id, version_group",
    [objectId],
  );
  const aborted = row.rows[0];
  if (!aborted?.version_group) return;
  await tx.query(
    `update drive_object set is_current = true
     where id = (
       select id from drive_object
       where owner_user_id = $1 and (id = $2 or version_group = $2) and status = 'stored'
       order by version_number desc, created_at desc limit 1)
     and not exists (
       select 1 from drive_object
       where owner_user_id = $1 and (id = $2 or version_group = $2)
         and status in ('pending', 'stored') and is_current = true)`,
    [aborted.owner_user_id, aborted.version_group],
  );
}

export async function reconcileDrive(): Promise<void> {
  const { config, store } = await ready();
  const pg = await database();
  const pending = await pg.query<ObjectRow>(
    "select id, owner_user_id, byte_size, media_type, sha256, display_name, object_key, status, idempotency_key, created_at, stored_at from drive_object where status in ('pending', 'deleting')",
  );
  const cutoff = Date.now() - config.staleMs;
  for (const row of pending.rows) {
    const created = new Date(row.created_at).getTime();
    if (created > cutoff) continue;
    if (row.status === "pending") {
      const onDisk = await store.exists(row.object_key);
      if (onDisk) {
        await pg.transaction(async (tx) => {
          const moved = await tx.query(
            `update drive_object set status = 'stored', stored_at = now()
             where id = $1 and status = 'pending' returning id`,
            [row.id],
          );
          if (moved.rows.length === 0) return;
          await tx.query(
            `update drive_quota
             set bytes_reserved = bytes_reserved - $2, bytes_stored = bytes_stored + $2
             where owner_user_id = $1`,
            [row.owner_user_id, row.byte_size],
          );
          await audit(tx, row.owner_user_id, "upload_stored", row.id, null);
        });
      } else {
        await pg.transaction(async (tx) => {
          const cleared = await tx.query(
            "update drive_object set status = 'aborted' where id = $1 and status = 'pending' returning id",
            [row.id],
          );
          if (cleared.rows.length === 0) return;
          await reinstateCurrentVersion(tx, row.id);
          await tx.query(
            "update drive_quota set bytes_reserved = bytes_reserved - $2 where owner_user_id = $1",
            [row.owner_user_id, row.byte_size],
          );
          await audit(tx, row.owner_user_id, "upload_aborted", row.id, null);
        });
      }
    } else {
      // Recovered 'deleting' row. finishDelete re-reads the row and uses
      // stored_at to pick the quota bucket, so a delete that crashed while
      // the object was pending refunds bytes_reserved, not bytes_stored.
      await store.remove(row.object_key);
      await finishDelete(pg, row);
    }
  }
}

async function finishDelete(
  pg: Queryable & { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> },
  row: ObjectRow,
) {
  await pg.transaction(async (tx) => {
    const current = await tx.query<ObjectRow>(
      "select id, owner_user_id, byte_size, status, object_key, stored_at from drive_object where id = $1 and status = 'deleting'",
      [row.id],
    );
    const live = current.rows[0];
    if (!live) return;
    await tx.query("update drive_object set status = 'deleted' where id = $1 and status = 'deleting'", [
      row.id,
    ]);
    // Which quota counter holds this object's bytes is decided by the DB row,
    // not the caller's snapshot: a reservation moves bytes_reserved ->
    // bytes_stored exactly when stored_at is stamped, so stored_at stays the
    // truth across crashed deletes and concurrent delete callers.
    const bucket = live.stored_at == null ? "pending" : "stored";
    await tx.query(
      `update drive_quota set
         bytes_stored = case when $3 = 'stored' then greatest(bytes_stored - $2, 0) else bytes_stored end,
         bytes_reserved = case when $3 = 'pending' then greatest(bytes_reserved - $2, 0) else bytes_reserved end
       where owner_user_id = $1`,
      [live.owner_user_id, live.byte_size, bucket],
    );
    await audit(tx, live.owner_user_id, "delete", live.id, null);
  });
}

export interface StoredObject {
  id: string;
  byteSize: number;
  mediaType: string;
  displayName: string;
  sha256: string;
  status: string;
  folderId: string | null;
  starred: boolean;
  trashedAt: string | null;
  versionGroup: string;
  versionNumber: number;
  isCurrent: boolean;
  previewClass: string | null;
  createdAt: string | null;
}

function present(row: ObjectRow): StoredObject {
  return {
    id: row.id,
    byteSize: row.byte_size,
    mediaType: row.media_type,
    displayName: row.display_name,
    sha256: row.sha256,
    status: row.status,
    folderId: row.folder_id ?? null,
    starred: Boolean(row.starred),
    trashedAt: row.trashed_at ? new Date(row.trashed_at).toISOString() : null,
    versionGroup: row.version_group ?? row.id,
    versionNumber: row.version_number ?? 1,
    isCurrent: row.is_current !== false,
    previewClass: row.preview_class ?? null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

const OBJECT_COLUMNS = `id, owner_user_id, byte_size, media_type, sha256, display_name, object_key, status, idempotency_key, created_at, folder_id, trashed_at, starred, version_group, version_number, is_current, preview_class`;

/**
 * 404 unless `folderId` is a folder this user owns that is not in the trash, directly or through
 * a trashed folder above it (a file put there would be hidden at once).
 */
export async function assertOwnLiveFolder(tx: Queryable, folderId: string, userId: string) {
  const folder = await tx.query(
    `select f.id from drive_folder f
     where f.id = $1 and f.owner_user_id = $2 and f.trashed_at is null and ${FOLDER_NO_TRASHED_ANCESTOR}`,
    [folderId, userId],
  );
  if (folder.rows.length === 0) throw new DriveError(404, "not_found");
}

async function placeObject(
  tx: Queryable,
  input: { userId: string; folderId?: string | null; versionOf?: string | null; previewClass?: string | null },
  id: string,
) {
  if (input.previewClass && !isPreviewClass(input.previewClass)) throw new DriveError(400, "bad_preview_class");
  const preview = input.previewClass ?? null;
  if (input.versionOf) {
    const prev = await tx.query<{ id: string; version_group: string | null; folder_id: string | null }>(
      `select id, version_group, folder_id from drive_object
       where id = $1 and owner_user_id = $2 and status = 'stored' and trashed_at is null`,
      [input.versionOf, input.userId],
    );
    const prior = prev.rows[0];
    if (!prior) throw new DriveError(404, "not_found");
    const group = prior.version_group ?? prior.id;
    const counted = await tx.query<{ n: number }>(
      `select count(*)::int as n from drive_object
       where owner_user_id = $1 and status in ('pending', 'stored') and (id = $2 or version_group = $2)`,
      [input.userId, group],
    );
    // `counted` is the versions already stored; the new one would make it one more. Cap: 20 in all.
    if ((counted.rows[0]?.n ?? 0) >= 20) throw new DriveError(409, "version_limit");
    const max = await tx.query<{ n: number }>(
      `select coalesce(max(version_number), 1)::int as n from drive_object
       where owner_user_id = $1 and (id = $2 or version_group = $2)`,
      [input.userId, group],
    );
    await tx.query(
      `update drive_object set is_current = false, version_group = $2
       where owner_user_id = $1 and (id = $2 or version_group = $2)`,
      [input.userId, group],
    );
    // No folder named (undefined, or the null every upload route sends when the field is absent)
    // keeps the file where it is; a new version used to drop to the root instead.
    const folderId = input.folderId || prior.folder_id;
    // A folder named by the caller must be theirs and live, same as a first upload (below).
    if (input.folderId) await assertOwnLiveFolder(tx, input.folderId, input.userId);
    await tx.query(
      `update drive_object
       set version_group = $2, version_number = $3, is_current = true, folder_id = $4, preview_class = $5
       where id = $1`,
      [id, group, (max.rows[0]?.n ?? 1) + 1, folderId, preview],
    );
    return;
  }
  const folderId = input.folderId ?? null;
  if (folderId) await assertOwnLiveFolder(tx, folderId, input.userId);
  if (folderId || preview) {
    await tx.query("update drive_object set folder_id = $2, preview_class = $3 where id = $1", [
      id,
      folderId,
      preview,
    ]);
  }
}

export async function uploadObject(input: {
  userId: string;
  bytes: Uint8Array;
  mediaType: string;
  displayName: string;
  idempotencyKey: string;
  folderId?: string | null;
  versionOf?: string | null;
  previewClass?: string | null;
}): Promise<StoredObject> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.idempotencyKey)) {
    throw new DriveError(400, "bad_idempotency_key");
  }
  if (!isAllowedType(input.mediaType) || !magicMatches(input.mediaType, input.bytes)) {
    throw new DriveError(415, "type_rejected");
  }
  const { config, store } = await ready();
  if (input.bytes.byteLength > config.maxObjectBytes) throw new DriveError(413, "too_large");
  await reconcileDrive();
  const digest = sha256(input.bytes);
  const pg = await database();
  const reserved = await pg.transaction(async (tx) => {
    await ensureQuota(tx, input.userId, config.quotaBytes);
    const existing = await tx.query<ObjectRow>(
      "select id, owner_user_id, byte_size, media_type, sha256, display_name, object_key, status, idempotency_key, created_at from drive_object where owner_user_id = $1 and idempotency_key = $2 for update",
      [input.userId, input.idempotencyKey],
    );
    const prior = existing.rows[0];
    if (prior) {
      if (prior.status === "stored" && prior.sha256 === digest) {
        return { kind: "replay" as const, object: present(prior) };
      }
      if (prior.status === "pending") throw new DriveError(409, "upload_in_progress");
      if (prior.status === "stored") throw new DriveError(409, "idempotency_conflict");
      throw new DriveError(409, "upload_aborted");
    }
    const locked = await tx.query<{ bytes_reserved: number; bytes_stored: number; byte_quota: number }>(
      "select bytes_reserved, bytes_stored, byte_quota from drive_quota where owner_user_id = $1 for update",
      [input.userId],
    );
    const quota = locked.rows[0];
    if (!quota || quota.bytes_reserved + quota.bytes_stored + input.bytes.byteLength > quota.byte_quota) {
      throw new DriveError(409, "quota_exceeded");
    }
    const id = randomUUID();
    const objectKey = newObjectKey(input.userId, id);
    await tx.query(
      `insert into drive_object
        (id, owner_user_id, byte_size, media_type, sha256, display_name, object_key, status, idempotency_key)
       values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)`,
      [id, input.userId, input.bytes.byteLength, input.mediaType, digest, input.displayName, objectKey, input.idempotencyKey],
    );
    await tx.query(
      "update drive_quota set bytes_reserved = bytes_reserved + $2 where owner_user_id = $1",
      [input.userId, input.bytes.byteLength],
    );
    await placeObject(tx, input, id);
    return { kind: "new" as const, id, objectKey };
  });
  if (reserved.kind === "replay") return reserved.object;
  try {
    await store.put(reserved.objectKey, input.bytes);
  } catch (err) {
    await pg.transaction(async (tx) => {
      const cleared = await tx.query(
        "update drive_object set status = 'aborted' where id = $1 and status = 'pending' returning id",
        [reserved.id],
      );
      if (cleared.rows.length === 0) return;
      await reinstateCurrentVersion(tx, reserved.id);
      await tx.query(
        "update drive_quota set bytes_reserved = bytes_reserved - $2 where owner_user_id = $1",
        [input.userId, input.bytes.byteLength],
      );
      await audit(tx, input.userId, "upload_aborted", reserved.id, null);
    });
    await store.remove(reserved.objectKey).catch(() => undefined);
    if (err instanceof DriveError) throw err;
    throw new DriveError(500, "store_failed");
  }
  await pg.transaction(async (tx) => {
    const moved = await tx.query(
      "update drive_object set status = 'stored', stored_at = now() where id = $1 and status = 'pending' returning id",
      [reserved.id],
    );
    if (moved.rows.length === 0) return;
    await tx.query(
      "update drive_quota set bytes_reserved = bytes_reserved - $2, bytes_stored = bytes_stored + $2 where owner_user_id = $1",
      [input.userId, input.bytes.byteLength],
    );
    await audit(tx, input.userId, "upload_stored", reserved.id, null);
  });
  // Report what was stored: a new version's group, number and inherited folder come from placeObject.
  const saved = await pg.query<ObjectRow>(`select ${OBJECT_COLUMNS} from drive_object where id = $1`, [reserved.id]);
  if (saved.rows[0]) return present(saved.rows[0]);
  return {
    id: reserved.id,
    byteSize: input.bytes.byteLength,
    mediaType: input.mediaType,
    displayName: input.displayName,
    sha256: digest,
    status: "stored",
    folderId: input.folderId ?? null,
    starred: false,
    trashedAt: null,
    versionGroup: reserved.id,
    versionNumber: 1,
    isCurrent: true,
    previewClass: input.previewClass ?? null,
    createdAt: new Date().toISOString(),
  };
}

export interface ListFilter {
  trash?: boolean;
  starred?: boolean;
  photos?: boolean;
  rooted?: boolean;
  folderId?: string | null;
  query?: string;
}

export async function listObjects(userId: string, filter: ListFilter = {}): Promise<StoredObject[]> {
  await ready();
  const pg = await database();
  const trash = filter.trash === true;
  const params: unknown[] = [userId, trash];
  let sql = `select ${OBJECT_COLUMNS.split(", ").map((column) => `o.${column}`).join(", ")}
     from drive_object o
     where o.owner_user_id = $1 and o.status in ('pending', 'stored') and o.is_current = true
       and (
         -- A trashed folder hides everything below it at any depth, as for share links.
         ($2::boolean = true and (o.trashed_at is not null or not ${NO_TRASHED_ANCESTOR}))
         or ($2::boolean = false and o.trashed_at is null and ${NO_TRASHED_ANCESTOR})
       )`;
  if (filter.starred) sql += " and o.starred = true";
  if (filter.photos) sql += " and (o.preview_class = 'image' or o.media_type like 'image/%')";
  if (filter.rooted) {
    params.push(filter.folderId ?? null);
    sql += ` and o.folder_id is not distinct from $${params.length}`;
  }
  if (filter.query) {
    const cleaned = filter.query.replace(/[%_\\]/g, "").trim().slice(0, 80);
    if (cleaned) {
      params.push(`%${cleaned}%`);
      sql += ` and o.display_name ilike $${params.length} and o.display_name not like 'cmls1.%'`;
    }
  }
  sql += " order by o.created_at desc";
  const rows = await pg.query<ObjectRow>(sql, params);
  return rows.rows.map(present);
}

export async function readObject(userId: string, objectId: string): Promise<{ meta: StoredObject; bytes: Uint8Array }> {
  const { store } = await ready();
  const pg = await database();
  const found = await pg.query<ObjectRow>(
    `select ${OBJECT_COLUMNS}
     from drive_object where id = $1 and owner_user_id = $2 and status = 'stored'`,
    [objectId, userId],
  );
  let row: ObjectRow | undefined = found.rows[0];
  if (!row) row = await grantedObject(pg, userId, objectId);
  if (!row) throw new DriveError(404, "not_found");
  const bytes = await store.get(row.object_key);
  await audit(pg, userId, "download", row.id, null);
  return { meta: present(row), bytes };
}

export async function deleteObject(userId: string, objectId: string): Promise<void> {
  const { store } = await ready();
  const pg = await database();
  const claimed = await pg.transaction(async (tx) => {
    const found = await tx.query<ObjectRow>(
      `select id, owner_user_id, byte_size, media_type, sha256, display_name, object_key, status, idempotency_key, created_at, stored_at,
              version_group, is_current
       from drive_object where id = $1 and owner_user_id = $2 and status in ('pending', 'stored', 'deleting')
       for update`,
      [objectId, userId],
    );
    const row = found.rows[0];
    if (!row) throw new DriveError(404, "not_found");
    if (row.status !== "deleting") {
      await tx.query("update drive_object set status = 'deleting' where id = $1", [row.id]);
    }
    await tx.query("update drive_share set revoked_at = now() where object_id = $1 and revoked_at is null", [
      row.id,
    ]);
    return row;
  });
  await store.remove(claimed.object_key);
  // Pass the pre-claim snapshot through; finishDelete re-reads the DB row and
  // uses stored_at to pick the right quota bucket, so a delete racing another
  // delete (or recovering one that crashed mid-flight) refunds the same
  // counter the reservation was actually held in.
  await finishDelete(pg, claimed);
  // Deleting the current version deletes the file. Its earlier versions are never listed on their own
  // (listings show only is_current rows), so leaving them stored hid them from the owner while they
  // kept counting against quota with no way to remove them. A non-current version deletes only itself.
  if (claimed.is_current !== false && claimed.version_group) {
    const rest = await pg.query<{ id: string }>(
      `select id from drive_object
       where owner_user_id = $1 and (id = $2 or version_group = $2) and id <> $3
         and status in ('pending', 'stored', 'deleting')`,
      [userId, claimed.version_group, claimed.id],
    );
    for (const other of rest.rows) {
      await deleteObject(userId, other.id).catch((error: unknown) => {
        if (!(error instanceof DriveError && error.status === 404)) throw error;
      });
    }
  }
}

export async function createShare(input: {
  userId: string;
  objectId: string;
  consent: boolean;
  expiresInSeconds: number;
  password?: string;
  maxDownloads?: number | null;
}): Promise<{ id: string; token: string; expiresAt: string; hasPassword: boolean; maxDownloads: number | null }> {
  if (input.consent !== true) throw new DriveError(400, "consent_required");
  if (!Number.isInteger(input.expiresInSeconds) || input.expiresInSeconds < 60 || input.expiresInSeconds > 604800) {
    throw new DriveError(400, "bad_expiry");
  }
  await ready();
  const pg = await database();
  const token = randomBytes(32).toString("base64url");
  const hash = tokenHash(token);
  const shareId = randomUUID();
  const expiresAt = new Date(Date.now() + input.expiresInSeconds * 1000).toISOString();
  let passwordHash: string | null = null;
  if (input.password) {
    if (input.password.length < 4 || input.password.length > 128) throw new DriveError(400, "bad_password");
    passwordHash = await hashSharePassword(input.password);
  }
  let maxDownloads: number | null = null;
  if (input.maxDownloads != null) {
    if (!Number.isInteger(input.maxDownloads) || input.maxDownloads < 1 || input.maxDownloads > 10000) {
      throw new DriveError(400, "bad_download_limit");
    }
    maxDownloads = input.maxDownloads;
  }
  await pg.transaction(async (tx) => {
    const found = await tx.query(
      // A file in the trash (or below a trashed folder) gets no new link: it could not serve until restored.
      `select o.id from drive_object o
       where o.id = $1 and o.owner_user_id = $2 and o.status = 'stored' and o.trashed_at is null
         and ${NO_TRASHED_ANCESTOR}`,
      [input.objectId, input.userId],
    );
    if (found.rows.length === 0) throw new DriveError(404, "not_found");
    await tx.query(
      `insert into drive_share (id, object_id, owner_user_id, token_hash, expires_at, password_hash, max_downloads)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [shareId, input.objectId, input.userId, hash, expiresAt, passwordHash, maxDownloads],
    );
    await audit(tx, input.userId, "share_create", input.objectId, shareId);
  });
  return { id: shareId, token, expiresAt, hasPassword: passwordHash !== null, maxDownloads };
}

export async function revokeShare(userId: string, shareId: string): Promise<void> {
  await ready();
  const pg = await database();
  const updated = await pg.query<{ object_id: string }>(
    `update drive_share set revoked_at = now()
     where id = $1 and owner_user_id = $2 and revoked_at is null
     returning object_id`,
    [shareId, userId],
  );
  const row = updated.rows[0];
  if (!row) {
    const own = await pg.query(
      "select id from drive_share where id = $1 and owner_user_id = $2",
      [shareId, userId],
    );
    if (own.rows.length === 0) throw new DriveError(404, "not_found");
    return;
  }
  await audit(pg, userId, "share_revoke", row.object_id, shareId);
}

export async function listShares(userId: string, objectId: string) {
  await ready();
  const pg = await database();
  const owned = await pg.query(
    "select id from drive_object where id = $1 and owner_user_id = $2",
    [objectId, userId],
  );
  if (owned.rows.length === 0) throw new DriveError(404, "not_found");
  const shares = await pg.query<{
    id: string;
    expires_at: string | Date;
    revoked_at: string | Date | null;
    password_hash: string | null;
    max_downloads: number | null;
    download_count: number;
  }>(
    `select id, expires_at, revoked_at, password_hash, max_downloads, download_count from drive_share
     where object_id = $1 and owner_user_id = $2 order by created_at desc`,
    [objectId, userId],
  );
  return shares.rows.map((share) => ({
    id: share.id,
    expiresAt: new Date(share.expires_at).toISOString(),
    revokedAt: share.revoked_at ? new Date(share.revoked_at).toISOString() : null,
    hasPassword: Boolean(share.password_hash),
    maxDownloads: share.max_downloads,
    downloadCount: share.download_count,
  }));
}

/**
 * SQL predicate on alias `o`: no folder above the object (its own folder, that folder's parent,
 * and so on) is in the trash. A trashed folder hides everything below it, not just its children.
 */
export const NO_TRASHED_ANCESTOR = `not exists (
       with recursive up(id, parent_id, trashed_at) as (
         select id, parent_id, trashed_at from drive_folder where id = o.folder_id
         union
         select p.id, p.parent_id, p.trashed_at from drive_folder p join up on p.id = up.parent_id
       ) select 1 from up where trashed_at is not null)`;

/** SQL predicate on alias `f`: no folder above folder `f` (at any depth) is in the trash. */
export const FOLDER_NO_TRASHED_ANCESTOR = `not exists (
       with recursive up(id, parent_id, trashed_at) as (
         select id, parent_id, trashed_at from drive_folder where id = f.parent_id
         union
         select p.id, p.parent_id, p.trashed_at from drive_folder p join up on p.id = up.parent_id
       ) select 1 from up where trashed_at is not null)`;

/**
 * Wrong share-password guesses per share, in this process (Drive runs as one Node process). After
 * SHARE_PASSWORD_MAX_FAILURES wrong guesses the link refuses further tries until the window ends, so
 * a short password cannot be brute-forced through the link.
 */
const SHARE_PASSWORD_MAX_FAILURES = 10;
const SHARE_PASSWORD_WINDOW_MS = 15 * 60 * 1000;
const passwordFailures = new Map<string, { count: number; until: number }>();

function notePasswordFailure(shareId: string): void {
  const now = Date.now();
  const current = passwordFailures.get(shareId);
  if (!current || current.until <= now) {
    if (passwordFailures.size > 10_000) {
      for (const [id, entry] of passwordFailures) if (entry.until <= now) passwordFailures.delete(id);
    }
    passwordFailures.set(shareId, { count: 1, until: now + SHARE_PASSWORD_WINDOW_MS });
  } else {
    current.count += 1;
  }
}

export async function readShared(token: string, password?: string): Promise<{ meta: StoredObject; bytes: Uint8Array }> {
  if (!token || token.length < 20) throw new DriveError(404, "not_found");
  const { store } = await ready();
  const pg = await database();
  const found = await pg.query<
    ObjectRow & { share_id: string; password_hash: string | null; max_downloads: number | null; download_count: number }
  >(
    `select o.id, o.owner_user_id, o.byte_size, o.media_type, o.sha256, o.display_name, o.object_key,
            o.status, o.idempotency_key, o.created_at, s.id as share_id, s.password_hash, s.max_downloads, s.download_count
     from drive_share s
     join drive_object o on o.id = s.object_id
     where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now() and o.status = 'stored'
       -- A file in the trash (directly or via any folder above it) stops serving its links; restoring brings them back.
       and o.trashed_at is null and ${NO_TRASHED_ANCESTOR}`,
    [tokenHash(token)],
  );
  const row = found.rows[0];
  if (!row) throw new DriveError(404, "not_found");
  if (row.password_hash) {
    const attempts = passwordFailures.get(row.share_id);
    if (attempts && attempts.until > Date.now() && attempts.count >= SHARE_PASSWORD_MAX_FAILURES) {
      throw new DriveError(429, "too_many_attempts");
    }
    // Only guesses count; asking without a password is how a viewer learns one is needed.
    // The guess is counted before the (slow) scrypt check, so a burst of parallel guesses cannot
    // all pass the limit above before any of them is recorded; a right one clears the count.
    if (!password) throw new DriveError(401, "password_required");
    notePasswordFailure(row.share_id);
    if (!(await passwordMatches(password, row.password_hash))) throw new DriveError(401, "password_required");
    passwordFailures.delete(row.share_id);
  }
  if (row.max_downloads != null && row.download_count >= row.max_downloads) {
    throw new DriveError(403, "download_limit");
  }
  // Count and check in one statement, so concurrent requests cannot all pass a stale limit check.
  const counted = await pg.query(
    `update drive_share set download_count = download_count + 1
     where id = $1 and (max_downloads is null or download_count < max_downloads) returning id`,
    [row.share_id],
  );
  if (counted.rows.length === 0) throw new DriveError(403, "download_limit");
  let bytes: Uint8Array;
  try {
    bytes = await store.get(row.object_key);
  } catch (error) {
    // Nothing was delivered: give the download back, or a failed read spends a limited link.
    await pg.query("update drive_share set download_count = greatest(download_count - 1, 0) where id = $1", [
      row.share_id,
    ]);
    throw error;
  }
  await audit(pg, row.owner_user_id, "share_download", row.id, row.share_id);
  return { meta: present(row), bytes };
}

export async function quotaFor(userId: string): Promise<{ quotaBytes: number; bytesReserved: number; bytesStored: number }> {
  const { config } = await ready();
  const pg = await database();
  await ensureQuota(pg, userId, config.quotaBytes);
  const rows = await pg.query<{ byte_quota: number; bytes_reserved: number; bytes_stored: number }>(
    "select byte_quota, bytes_reserved, bytes_stored from drive_quota where owner_user_id = $1",
    [userId],
  );
  const row = rows.rows[0];
  return {
    quotaBytes: row?.byte_quota ?? config.quotaBytes,
    bytesReserved: row?.bytes_reserved ?? 0,
    bytesStored: row?.bytes_stored ?? 0,
  };
}

export async function closeDrive(): Promise<void> {
  readyPromise = null;
  await closeDb();
}

async function grantedObject(db: Queryable, userId: string, objectId: string): Promise<ObjectRow | undefined> {
  const user = await db.query<{ email: string }>(`select "email" as email from "user" where "id" = $1`, [userId]);
  const identity = await db.query<{ cid: string }>("select cid from drive_identity where user_id = $1", [userId]);
  const email = user.rows[0]?.email ?? "";
  const cid = identity.rows[0]?.cid ?? "";
  const found = await db.query<ObjectRow>(
    `select ${OBJECT_COLUMNS.split(", ").map((column) => `o.${column}`).join(", ")}
     from drive_object o
     join drive_grant g on (g.object_id = o.id or (g.folder_id is not null and g.folder_id = o.folder_id))
     where o.id = $1 and o.status = 'stored' and o.trashed_at is null and g.revoked_at is null
       and ${NO_TRASHED_ANCESTOR}
       and (g.grantee_user_id = $2 or ($3 <> '' and lower(g.grantee_label) = lower($3)) or ($4 <> '' and g.grantee_label = $4))`,
    [objectId, userId, email, cid],
  );
  return found.rows[0];
}

function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(`scrypt$16384$8$1$${salt.toString("base64url")}$${key.toString("base64url")}`);
    });
  });
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  const key = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]) }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
  if (expected.length !== key.length) return false;
  return timingSafeEqual(expected, key);
}

export type { AllowedType };
