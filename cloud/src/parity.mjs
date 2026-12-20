import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { HttpError } from "./errors.mjs";

function num(value) {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("Integer out of range");
  return n;
}

export function hashSharePassword(password) {
  if (typeof password !== "string" || password.length < 4 || password.length > 128) {
    throw new HttpError(400, "InvalidPassword", "Share password is not valid");
  }
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export function sharePasswordMatches(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  // Only the parameters hashSharePassword writes are accepted: a corrupt or tampered record must
  // not throw (a 500) or request an arbitrarily expensive scrypt.
  if (parts[1] !== "16384" || parts[2] !== "8" || parts[3] !== "1" || salt.length === 0) return false;
  const key = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  if (expected.length !== key.length) return false;
  return timingSafeEqual(expected, key);
}

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export function assertBucket(bucket) {
  if (typeof bucket !== "string" || !BUCKET.test(bucket) || bucket.includes("..")) {
    throw new HttpError(400, "InvalidBucketName", "Bucket name is not allowed");
  }
}

export function assertKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) {
    throw new HttpError(400, "InvalidObjectName", "Object key is empty or too long");
  }
  if (key.includes("\0") || key.includes("\\") || key.startsWith("/")) {
    throw new HttpError(400, "InvalidObjectName", "Object key is not allowed");
  }
  if (key.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new HttpError(400, "InvalidObjectName", "Object key is not allowed");
  }
}

const PREVIEW_CLASSES = ["image", "pdf", "text", "video", "note", "other"];
const MEDIA = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const SEALED = /^[A-Za-z0-9+/=_.:-]{1,2048}$/;

function headerValue(headers, name) {
  const value = typeof headers?.get === "function" ? headers.get(name) : headers?.[name];
  return String((Array.isArray(value) ? value[0] : value) ?? "");
}

/**
 * Content type, preview class, sealed name, and whether the previous bytes stay, read from the
 * upload headers. Anything malformed is dropped, not stored. Same rules as the hosted function's
 * uploadMeta (supabase/functions/drive/parity.ts): before this, the Node server stored any
 * preview class, sealed name and content type it was sent, and only "1" kept the old version.
 */
export function uploadMeta(headers) {
  const rawType = headerValue(headers, "content-type").split(";")[0].trim().toLowerCase();
  const contentType = MEDIA.test(rawType) ? rawType : "application/octet-stream";
  const rawClass = headerValue(headers, "x-cumulus-preview-class").trim().toLowerCase();
  const previewClass = PREVIEW_CLASSES.includes(rawClass) ? rawClass : null;
  const rawSealed = headerValue(headers, "x-cumulus-sealed-name").trim();
  const sealedName = SEALED.test(rawSealed) ? rawSealed : null;
  const keep = headerValue(headers, "x-cumulus-keep-version").trim().toLowerCase();
  return { contentType, previewClass, sealedName, keepVersion: keep === "1" || keep === "true" };
}

async function activity(drive, tenantId, action, objectKey) {
  await drive.db.query(
    "insert into activity (id, tenant_id, action, object_key, at) values ($1, $2, $3, $4, $5)",
    [`act_${randomBytes(8).toString("hex")}`, tenantId, action, objectKey ?? null, new Date().toISOString()],
  );
}

/** Parity operations that only read. Every other operation changes data and must be a POST with parity.write. */
export const PARITY_READ_OPS = new Set(["versions", "shared", "grants", "activity", "security"]);

/** Operations on one file. Each needs a valid bucket and key. */
const FILE_OPS = new Set(["trash", "restore", "star", "versions", "restore-version", "delete-version", "invite"]);
const VERSION_ID = /^ver_[0-9a-f]{16}$/;

/**
 * Extra Drive operations that sit beside the existing object API.
 * Unknown infrastructure stays explicit: mail delivery and device sync are not performed here.
 */
export async function runParity(drive, tenant, payload) {
  const op = payload.op;
  const bucket = payload.bucket;
  const key = payload.key;
  if (FILE_OPS.has(op)) {
    // Same rules as the hosted Drive function. Each operation below then requires the file to exist.
    assertBucket(bucket);
    assertKey(key);
    if ((op === "restore-version" || op === "delete-version") && !(typeof payload.versionId === "string" && VERSION_ID.test(payload.versionId))) {
      throw new HttpError(400, "NoSuchVersion", "Version not found");
    }
  }
  if (op === "trash" || op === "restore" || op === "star") {
    const row = await drive.db.getObject(tenant.id, bucket, key);
    if (!row) throw new HttpError(404, "NoSuchKey", "Object not found");
    const starred = [true, 1, "1", "true"].includes(payload.starred);
    if (op === "star") {
      await drive.db.query(
        "update objects set starred = $4 where tenant_id = $1 and bucket = $2 and object_key = $3",
        // Same rule as the Supabase function: only true/1/"1"/"true" star ("false" is not truthy here).
        [tenant.id, bucket, key, starred ? 1 : 0],
      );
    } else {
      await drive.db.query(
        "update objects set trashed_at = $4 where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, key, op === "trash" ? new Date().toISOString() : null],
      );
    }
    // Same action names as the Supabase function: unstarring is "unstar", not "star".
    await activity(drive, tenant.id, op === "star" ? (starred ? "star" : "unstar") : op, key);
    return { status: 200, body: { ok: true } };
  }
  if (op === "versions") {
    if (!(await drive.db.getObject(tenant.id, bucket, key))) throw new HttpError(404, "NoSuchKey", "Object not found");
    const rows = await drive.db.query(
      "select id, size_bytes, content_type, created_at from versions where tenant_id = $1 and bucket = $2 and object_key = $3 order by created_at desc",
      [tenant.id, bucket, key],
    );
    return {
      status: 200,
      body: { versions: rows.map((row) => ({ ...row, size_bytes: num(row.size_bytes) })) },
    };
  }
  if (op === "restore-version") {
    // Both rows are read inside the transaction that swaps them: an overwrite or a second restore
    // between an earlier read and the swap would keep a deleted or live blob as a "version".
    await drive.db.transaction(async (q) => {
      const objects = await q(
        "select * from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, key],
      );
      const current = objects[0];
      if (!current) throw new HttpError(404, "NoSuchKey", "Object not found");
      const rows = await q(
        "select * from versions where id = $1 and tenant_id = $2 and bucket = $3 and object_key = $4",
        [payload.versionId, tenant.id, bucket, key],
      );
      const version = rows[0];
      if (!version) throw new HttpError(404, "NoSuchVersion", "Version not found");
      await q(
        `insert into versions (id, tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          `ver_${randomBytes(8).toString("hex")}`,
          tenant.id,
          bucket,
          key,
          current.size_bytes,
          current.blob_id,
          current.sha256,
          current.plaintext_sha256,
          current.content_type,
          current.envelope_json,
          current.created_at,
        ],
      );
      await q(
        `update objects set size_bytes = $1, blob_id = $2, sha256 = $3, plaintext_sha256 = $4, content_type = $5, envelope_json = $6, created_at = $7, trashed_at = null
         where tenant_id = $8 and bucket = $9 and object_key = $10`,
        [
          version.size_bytes,
          version.blob_id,
          version.sha256,
          version.plaintext_sha256,
          version.content_type,
          version.envelope_json,
          version.created_at,
          tenant.id,
          bucket,
          key,
        ],
      );
      // The restored generation is the live object now. Keeping its version row would point two rows
      // at one blob (a later overwrite deleted it under the version) and count its bytes twice.
      await q("delete from versions where id = $1 and tenant_id = $2", [version.id, tenant.id]);
    });
    await activity(drive, tenant.id, "version", key);
    return { status: 200, body: { ok: true } };
  }
  if (op === "delete-version") {
    // The way to free a history slot (20 per file) or its bytes without deleting the file.
    let unused = null;
    await drive.db.transaction(async (q) => {
      const [current] = await q(
        "select blob_id from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, key],
      );
      if (!current) throw new HttpError(404, "NoSuchKey", "Object not found");
      const [version] = await q(
        "select blob_id, size_bytes from versions where id = $1 and tenant_id = $2 and bucket = $3 and object_key = $4",
        [payload.versionId, tenant.id, bucket, key],
      );
      if (!version) throw new HttpError(404, "NoSuchVersion", "Version not found");
      if (version.blob_id === current.blob_id) throw new HttpError(409, "VersionInUse", "This version is the current file");
      await q("delete from versions where id = $1 and tenant_id = $2", [payload.versionId, tenant.id]);
      const others = await q("select id from versions where tenant_id = $1 and blob_id = $2", [tenant.id, version.blob_id]);
      if (others.length) return;
      await q(
        "update tenants set used_bytes = case when used_bytes > $2 then used_bytes - $2 else 0 end where id = $1",
        [tenant.id, num(version.size_bytes)],
      );
      unused = version.blob_id;
    });
    if (unused) await drive.storage.delete(tenant.id, unused).catch(() => undefined);
    return { status: 200, body: { ok: true } };
  }
  if (op === "invite") {
    if (payload.role !== "viewer" && payload.role !== "editor") {
      throw new HttpError(400, "InvalidRole", "Role must be viewer or editor");
    }
    if (typeof payload.cid !== "string" || !/^cid_[a-z0-9_-]{1,64}$/.test(payload.cid)) {
      throw new HttpError(400, "InvalidCid", "Cumulus://ID is not valid");
    }
    if (payload.cid === tenant.cid) throw new HttpError(400, "InvalidCid", "Cannot invite the owner");
    let id = `gr_${randomBytes(8).toString("hex")}`;
    // Checked and written in one transaction, so a delete cannot land between the two and leave a
    // grant on whatever is uploaded under this key next.
    await drive.db.transaction(async (q) => {
      const [row] = await q(
        "select trashed_at from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, key],
      );
      // A file in its owner's trash is not shared while it is there; invite after restoring it.
      if (!row || row.trashed_at) throw new HttpError(404, "NoSuchKey", "Object not found");
      // Inviting someone again changes their role. A second row would list the file twice.
      const live = await q(
        "select id from grants where tenant_id = $1 and bucket = $2 and object_key = $3 and grantee_cid = $4 and revoked_at is null order by created_at desc",
        [tenant.id, bucket, key, payload.cid],
      );
      if (live.length) {
        id = live[0].id;
        await q(
          "update grants set role = $5 where tenant_id = $1 and bucket = $2 and object_key = $3 and grantee_cid = $4 and revoked_at is null",
          [tenant.id, bucket, key, payload.cid, payload.role],
        );
        return;
      }
      await q(
        `insert into grants (id, tenant_id, bucket, object_key, grantee_cid, role, created_at, revoked_at)
         values ($1, $2, $3, $4, $5, $6, $7, null)`,
        [id, tenant.id, bucket, key, payload.cid, payload.role, new Date().toISOString()],
      );
    });
    await activity(drive, tenant.id, "invite", key);
    return { status: 201, body: { id, role: payload.role, cid: payload.cid } };
  }
  if (op === "shared") {
    const rows = await drive.db.query(
      // A file in its owner's trash is not shared while it is there, so it is not listed (or named).
      `select g.id, g.tenant_id, g.bucket, g.object_key, g.role from grants g
       join objects o on o.tenant_id = g.tenant_id and o.bucket = g.bucket and o.object_key = g.object_key
       where g.grantee_cid = $1 and g.revoked_at is null and o.trashed_at is null
       order by g.created_at desc`,
      [tenant.cid],
    );
    return { status: 200, body: { grants: rows } };
  }
  if (op === "grants") {
    // The owner's live invites, so each one can be withdrawn. Files in the trash are included:
    // their grants come back into force on restore.
    const rows = await drive.db.query(
      "select id, bucket, object_key, grantee_cid, role, created_at from grants where tenant_id = $1 and revoked_at is null order by created_at desc",
      [tenant.id],
    );
    return { status: 200, body: { grants: rows } };
  }
  if (op === "revoke-invite") {
    const [grant] = await drive.db.query("select bucket, object_key, grantee_cid from grants where id = $1 and tenant_id = $2", [
      typeof payload.id === "string" ? payload.id : "",
      tenant.id,
    ]);
    if (!grant) throw new HttpError(404, "NoSuchGrant", "Invite not found");
    // Every invite of this person to this file, not only the one named: a second invite would
    // otherwise keep the access the owner just withdrew.
    await drive.db.query(
      "update grants set revoked_at = $5 where tenant_id = $1 and bucket = $2 and object_key = $3 and grantee_cid = $4 and revoked_at is null",
      [tenant.id, grant.bucket, grant.object_key, grant.grantee_cid, new Date().toISOString()],
    );
    return { status: 200, body: { ok: true } };
  }
  if (op === "activity") {
    const rows = await drive.db.query(
      "select id, action, object_key, at from activity where tenant_id = $1 order by at desc limit 50",
      [tenant.id],
    );
    return { status: 200, body: { events: rows } };
  }
  if (op === "security") {
    return {
      status: 200,
      body: {
        twoFactor: "deferred",
        securityKeys: "deferred",
        authority: "id.cumuluscloud.app",
        sync: "deferred",
        mail: "deferred",
        reason:
          "2FA and security keys stay at Cumulus://ID. This host is not a trusted session origin. Desktop sync, offline file bodies, and mail delivery are not running in this process.",
      },
    };
  }
  throw new HttpError(404, "NotFound", "Unknown parity operation");
}

/** @param {string | null} [grantId] read the file this one invite names, not the newest grant's. */
export async function readGranted(drive, cid, bucket, key, grantId = null) {
  // One person can hold grants on the same bucket/key from several owners. Serve the newest grant
  // whose file is still live, rather than whichever row came first (that one may be trashed or gone).
  const rows = await drive.db.query(
    `select tenant_id, role from grants
     where grantee_cid = $1 and bucket = $2 and object_key = $3 and revoked_at is null
     ${grantId === null ? "" : "and id = $4"}
     order by created_at desc`,
    grantId === null ? [cid, bucket, key] : [cid, bucket, key, grantId],
  );
  const seen = new Set();
  for (const grant of rows) {
    if (seen.has(grant.tenant_id)) continue;
    seen.add(grant.tenant_id);
    // A file the owner has put in the trash is not shared while it is there.
    try {
      return await drive.readObject(grant.tenant_id, bucket, key, { skipTrashed: true });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
  }
  return null;
}
