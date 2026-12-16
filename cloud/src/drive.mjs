import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./errors.mjs";
import { LIMITS } from "./limits.mjs";
import { authenticate, requirePurpose } from "./auth.mjs";
import { createEnvelope, sha256, signShare, verifyShare } from "./crypto.mjs";
import {
  PARITY_READ_OPS,
  hashSharePassword,
  readGranted,
  runParity,
  sharePasswordMatches,
  uploadMeta,
  assertBucket,
  assertKey,
} from "./parity.mjs";
import { log } from "./log.mjs";
import { corsHeaders } from "./config.mjs";
import { applyGeoHook, requestHint } from "../../src/lib/geo/hook.mjs";

const NAME = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const CID = /^cid_[a-z0-9_-]{1,64}$/;

function num(value) {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("Integer out of range");
  return n;
}

function newId(prefix) {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function aadFor(tenantId, blobId) {
  return `${tenantId}\n${blobId}`;
}

async function tenantFromCid(db, cid) {
  const tenant = await db.getTenantByCid(cid);
  if (!tenant) throw new HttpError(403, "AccessDenied", "CID is not bound to a tenant");
  return tenant;
}

function quotaError(message) {
  const error = new HttpError(403, "QuotaExceeded", message);
  error.quota = true;
  return error;
}

/**
 * Cumulus Drive. Filesystem is the primary storage driver. Metadata and quotas
 * are in SQLite or local Postgres. Nothing here contacts the live Supabase project.
 */
export function createDrive(options) {
  const limits = { ...LIMITS, ...options.limits };
  const envelope = createEnvelope(options.masterKey);
  const db = options.db;
  const storage = options.storage;
  const now = options.now ?? (() => new Date());
  // Wrong share-password guesses per link (this process). Links live at most 900 s, but a short
  // password could still be guessed at request speed; 10 wrong tries lock the link for 15 minutes.
  const passwordFailures = new Map();

  // Action names match the Supabase function (upload, delete, share, star/unstar, trash, restore,
  // version, invite): the console shows them as written, whichever plane served the Drive.
  async function recordActivity(tenantId, action, objectKey) {
    await db.query("insert into activity (id, tenant_id, action, object_key, at) values ($1, $2, $3, $4, $5)", [
      newId("act"),
      tenantId,
      action,
      objectKey,
      now().toISOString(),
    ]);
  }
  const PASSWORD_MAX_FAILURES = 10;
  const PASSWORD_WINDOW_MS = 15 * 60 * 1000;

  async function putObject(tenant, bucket, objectKey, plaintext, contentType, extras = {}) {
    assertBucket(bucket);
    assertKey(objectKey);
    if (plaintext.length > limits.maxFileBytes) {
      throw quotaError("Object exceeds the per-file cap");
    }
    const blobId = randomBytes(16).toString("hex");
    const sealed = envelope.seal(plaintext, aadFor(tenant.id, blobId));
    const digest = sha256(sealed.ciphertext);
    await storage.put(tenant.id, blobId, sealed.ciphertext);
    let previousBlob = null;
    try {
      await db.transaction(async (q) => {
        const existingRows = await q(
          "select * from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
          [tenant.id, bucket, objectKey],
        );
        const existing = existingRows[0];
        const keep = Boolean(existing && extras.keepVersion);
        if (keep) {
          const versionRows = await q(
            "select count(*) as n from versions where tenant_id = $1 and bucket = $2 and object_key = $3",
            [tenant.id, bucket, objectKey],
          );
          if (num(versionRows[0].n) >= 20) {
            throw new HttpError(409, "VersionLimit", "Version history is capped at 20; delete an earlier version in History first");
          }
        }
        const tenantRows = await q("select * from tenants where id = $1", [tenant.id]);
        const current = tenantRows[0];
        const projectRows = await q(
          "select coalesce(sum(used_bytes), 0) as used_bytes from tenants",
        );
        const oldSize = existing ? num(existing.size_bytes) : 0;
        const deltaBytes = keep ? plaintext.length : plaintext.length - oldSize;
        const deltaObjects = existing ? 0 : 1;
        const usedBytes = num(current.used_bytes) + deltaBytes;
        const usedObjects = num(current.used_objects) + deltaObjects;
        if (usedBytes > num(current.max_bytes) || usedObjects > num(current.max_objects)) {
          throw quotaError("Tenant quota exceeded");
        }
        if (num(projectRows[0].used_bytes) + deltaBytes > limits.projectBytes) {
          throw quotaError("Project storage cap exceeded");
        }
        if (existing) {
          if (!keep) previousBlob = existing.blob_id;
          if (keep) {
            await q(
              `insert into versions (
                id, tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256,
                content_type, envelope_json, created_at
              ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
              [
                newId("ver"),
                tenant.id,
                bucket,
                objectKey,
                oldSize,
                existing.blob_id,
                existing.sha256,
                existing.plaintext_sha256,
                existing.content_type,
                existing.envelope_json,
                existing.created_at,
              ],
            );
          }
          await q(
            `update objects set size_bytes = $1, blob_id = $2, sha256 = $3, plaintext_sha256 = $4,
             content_type = $5, envelope_json = $6, created_at = $7, trashed_at = null,
             sealed_name = coalesce($8, sealed_name), preview_class = coalesce($9, preview_class)
             where tenant_id = $10 and bucket = $11 and object_key = $12`,
            [
              plaintext.length,
              blobId,
              digest,
              sha256(plaintext),
              contentType,
              JSON.stringify(sealed.envelope),
              now().toISOString(),
              extras.sealedName || null,
              extras.previewClass || null,
              tenant.id,
              bucket,
              objectKey,
            ],
          );
        } else {
          await q(
            `insert into objects (
              tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256,
              content_type, envelope_json, created_at, sealed_name, preview_class
            ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              tenant.id,
              bucket,
              objectKey,
              plaintext.length,
              blobId,
              digest,
              sha256(plaintext),
              contentType,
              JSON.stringify(sealed.envelope),
              now().toISOString(),
              extras.sealedName || null,
              extras.previewClass || null,
            ],
          );
        }
        await q("update tenants set used_bytes = $2, used_objects = $3 where id = $1", [
          tenant.id,
          usedBytes,
          usedObjects,
        ]);
      });
    } catch (error) {
      await storage.delete(tenant.id, blobId).catch(() => undefined);
      throw error;
    }
    if (previousBlob) await storage.delete(tenant.id, previousBlob).catch(() => undefined);
    await recordActivity(tenant.id, "upload", objectKey);
    return { size: plaintext.length, sha256: sha256(plaintext) };
  }

  /** @param {{ skipTrashed?: boolean }} [opts] skipTrashed: a trashed object reads as missing. */
  async function readObject(tenantId, bucket, objectKey, opts = {}) {
    const liveRow = async () => {
      const found = await db.getObject(tenantId, bucket, objectKey);
      if (!found || (opts.skipTrashed && found.trashed_at)) throw new HttpError(404, "NoSuchKey", "Object not found");
      return found;
    };
    let row = await liveRow();
    let ciphertext;
    // An overwrite or delete can remove the blob between reading the row and reading its bytes.
    // When the row has moved on, serve what it points at now (a deleted file is a 404).
    for (let attempt = 1; ; attempt++) {
      try {
        ciphertext = await storage.get(tenantId, row.blob_id);
        break;
      } catch (error) {
        if (attempt >= 5) throw error;
        const latest = await liveRow();
        if (latest.blob_id === row.blob_id) throw error;
        row = latest;
      }
    }
    if (sha256(ciphertext) !== row.sha256) {
      throw new HttpError(500, "ChecksumMismatch", "Stored bytes failed the checksum");
    }
    const plaintext = envelope.open(ciphertext, JSON.parse(row.envelope_json), aadFor(tenantId, row.blob_id));
    if (sha256(plaintext) !== row.plaintext_sha256) {
      throw new HttpError(500, "ChecksumMismatch", "Decrypted bytes failed the checksum");
    }
    return { plaintext, contentType: row.content_type, size: row.size_bytes };
  }

  async function deleteObject(tenant, bucket, objectKey) {
    let blobId = null;
    let versionBlobs = [];
    await db.transaction(async (q) => {
      const rows = await q(
        "select * from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, objectKey],
      );
      const existing = rows[0];
      if (!existing) throw new HttpError(404, "NoSuchKey", "Object not found");
      blobId = existing.blob_id;
      const tenantRows = await q("select * from tenants where id = $1", [tenant.id]);
      const current = tenantRows[0];
      await q("delete from objects where tenant_id = $1 and bucket = $2 and object_key = $3", [
        tenant.id,
        bucket,
        objectKey,
      ]);
      await q("delete from shares where tenant_id = $1 and bucket = $2 and object_key = $3", [
        tenant.id,
        bucket,
        objectKey,
      ]);
      // Grants go with the file: a new upload under the same key must not reach an old grantee.
      await q("delete from grants where tenant_id = $1 and bucket = $2 and object_key = $3", [
        tenant.id,
        bucket,
        objectKey,
      ]);
      // Kept versions count toward used_bytes; release them and their blobs too.
      const versions = await q(
        "select blob_id, size_bytes from versions where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, objectKey],
      );
      versionBlobs = versions.map((row) => row.blob_id).filter((id) => id && id !== blobId);
      const versionBytes = versions.reduce((sum, row) => sum + num(row.size_bytes), 0);
      await q("delete from versions where tenant_id = $1 and bucket = $2 and object_key = $3", [
        tenant.id,
        bucket,
        objectKey,
      ]);
      await q("update tenants set used_bytes = $2, used_objects = $3 where id = $1", [
        tenant.id,
        Math.max(0, num(current.used_bytes) - num(existing.size_bytes) - versionBytes),
        num(current.used_objects) - 1,
      ]);
    });
    if (blobId) await storage.delete(tenant.id, blobId).catch(() => undefined);
    for (const id of new Set(versionBlobs)) await storage.delete(tenant.id, id).catch(() => undefined);
    await recordActivity(tenant.id, "delete", objectKey);
  }

  async function createShare(tenant, bucket, objectKey, ttlSeconds, extra = {}) {
    assertBucket(bucket);
    assertKey(objectKey);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 900) {
      throw new HttpError(400, "InvalidTtl", "Share links expire in 1 to 900 seconds");
    }
    const id = newId("shr");
    const exp = Math.floor(now().getTime() / 1000) + ttlSeconds;
    const createdAt = now().toISOString();
    const passwordHash = extra.password ? hashSharePassword(extra.password) : null;
    const maxDownloads = extra.maxDownloads ?? null;
    if (maxDownloads != null && (!Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 10000)) {
      throw new HttpError(400, "InvalidLimit", "Download limit is not valid");
    }
    // The file is checked and the link written in one transaction: a delete in between would leave
    // a link that opens whatever is uploaded under this key next.
    await db.transaction(async (q) => {
      const [row] = await q(
        "select trashed_at from objects where tenant_id = $1 and bucket = $2 and object_key = $3",
        [tenant.id, bucket, objectKey],
      );
      // A trashed file serves no links, so a new link for it would only ever 404: refuse it, as invites are.
      if (!row || row.trashed_at) throw new HttpError(404, "NoSuchKey", "Object not found");
      await q(
        `insert into shares (id, tenant_id, bucket, object_key, expires_at, revoked_at, created_at, password_hash, max_downloads)
         values ($1, $2, $3, $4, $5, null, $6, $7, $8)`,
        [id, tenant.id, bucket, objectKey, new Date(exp * 1000).toISOString(), createdAt, passwordHash, maxDownloads],
      );
    });
    await recordActivity(tenant.id, "share", objectKey);
    const sig = signShare(options.shareSecret, id, exp);
    const base = String(options.publicBaseUrl || "").replace(/\/+$/, "");
    const path = `/v1/shared?shareId=${encodeURIComponent(id)}&exp=${exp}&sig=${sig}`;
    return {
      shareId: id,
      expiresAt: new Date(exp * 1000).toISOString(),
      hasPassword: Boolean(passwordHash),
      maxDownloads,
      url: `${base}${path}`,
    };
  }

  async function revokeShare(tenant, shareId) {
    const rows = await db.query("select * from shares where id = $1 and tenant_id = $2", [shareId, tenant.id]);
    if (!rows[0]) throw new HttpError(404, "NoSuchShare", "Share not found");
    await db.query("update shares set revoked_at = $2 where id = $1", [shareId, now().toISOString()]);
  }

  async function openShare(shareId, exp, sig, password) {
    const expNumber = Number(exp);
    if (!shareId || !Number.isInteger(expNumber) || !sig) {
      throw new HttpError(403, "AccessDenied", "Share link is not valid");
    }
    if (!verifyShare(options.shareSecret, shareId, expNumber, sig)) {
      throw new HttpError(403, "AccessDenied", "Share link is not valid");
    }
    if (Math.floor(now().getTime() / 1000) > expNumber) {
      throw new HttpError(403, "ExpiredToken", "Share link has expired");
    }
    const rows = await db.query("select * from shares where id = $1", [shareId]);
    const share = rows[0];
    if (!share || share.revoked_at) throw new HttpError(403, "AccessDenied", "Share link is not valid");
    if (Date.parse(share.expires_at) !== expNumber * 1000) {
      throw new HttpError(403, "AccessDenied", "Share link is not valid");
    }
    if (share.password_hash) {
      const at = now().getTime();
      const tries = passwordFailures.get(shareId);
      if (tries && tries.until > at && tries.count >= PASSWORD_MAX_FAILURES) {
        throw new HttpError(429, "TooManyAttempts", "Too many wrong passwords; try again later");
      }
      if (!sharePasswordMatches(password, share.password_hash)) {
        // Only wrong guesses count; asking without a password is how a viewer learns one is needed.
        if (password) {
          if (!tries || tries.until <= at) {
            if (passwordFailures.size > 10_000) {
              for (const [id, entry] of passwordFailures) if (entry.until <= at) passwordFailures.delete(id);
            }
            passwordFailures.set(shareId, { count: 1, until: at + PASSWORD_WINDOW_MS });
          } else {
            tries.count += 1;
          }
        }
        throw new HttpError(401, "PasswordRequired", "Share password is required");
      }
      passwordFailures.delete(shareId);
    }
    if (share.max_downloads != null && num(share.download_count) >= num(share.max_downloads)) {
      throw new HttpError(403, "DownloadLimit", "Share download limit was reached");
    }
    // A file in the trash stops serving its links; restoring it brings them back. Checked before
    // counting, so a refused request does not use up a download.
    const target = await db.getObject(share.tenant_id, share.bucket, share.object_key);
    if (!target || target.trashed_at) throw new HttpError(404, "NoSuchKey", "Object not found");
    // Count and check in one statement, so concurrent requests cannot all pass a stale limit check.
    // The claim also requires the link to be unrevoked: a revoke that lands after the read above
    // must not still count and serve a download.
    const claimed = await db.query(
      "update shares set download_count = download_count + 1 where id = $1 and revoked_at is null and (max_downloads is null or download_count < max_downloads) returning id",
      [share.id],
    );
    if (!claimed[0]) {
      const current = await db.query("select revoked_at from shares where id = $1", [share.id]);
      if (!current[0] || current[0].revoked_at) throw new HttpError(403, "AccessDenied", "Share link is not valid");
      throw new HttpError(403, "DownloadLimit", "Share download limit was reached");
    }
    // The file can be trashed or deleted between the check above and the claim. Read it again
    // refusing trashed rows. Any failure here (file gone, storage down, checksum or decryption
    // error) means no byte was served, so the claimed download is given back.
    try {
      return await readObject(share.tenant_id, share.bucket, share.object_key, { skipTrashed: true });
    } catch (error) {
      // A failed refund must not hide why the download failed; the link just stays stricter.
      // try/catch, not .catch(): the SQLite query is synchronous and returns no promise.
      try {
        await db.query("update shares set download_count = download_count - 1 where id = $1 and download_count > 0", [share.id]);
      } catch {
        // Keep the download error.
      }
      throw error;
    }
  }

  return {
    db,
    storage,
    limits,
    putObject,
    readObject,
    deleteObject,
    createShare,
    revokeShare,
    openShare,
    async usage(tenant) {
      const fresh = await db.getTenant(tenant.id);
      const project = await db.projectUsage();
      return {
        tenantId: fresh.id,
        cid: fresh.cid,
        usedBytes: fresh.used_bytes,
        usedObjects: fresh.used_objects,
        maxBytes: fresh.max_bytes,
        maxObjects: fresh.max_objects,
        projectUsedBytes: project.usedBytes,
        projectBytes: limits.projectBytes,
        maxFileBytes: limits.maxFileBytes,
      };
    },
  };
}

/**
 * Headers for stored file bytes. The stored content type is whatever the uploader sent, so only
 * types that cannot run script are served inline; anything else (text/html, image/svg+xml, XML, JS)
 * is a download, and nosniff stops the browser from guessing its way back to HTML.
 */
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|text\/csv|application\/json|video\/(mp4|webm)|audio\/(mpeg|ogg|wav|webm|mp4))$/;

export function fileHeaders(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  const headers = { "content-type": contentType || "application/octet-stream", "x-content-type-options": "nosniff" };
  if (!INLINE_TYPES.test(type)) headers["content-disposition"] = "attachment";
  return headers;
}

/**
 * Responses carry decrypted files, signed share links and account data. A stored copy would outlive
 * a revoke, a delete, a download limit or sign-out, so no cache may keep one.
 */
function send(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, { "cache-control": "private, no-store", "content-length": String(payload.length), ...headers });
  res.end(payload);
}

function sendJson(res, status, value) {
  send(res, status, JSON.stringify(value), { "content-type": "application/json; charset=utf-8" });
}

function readBody(req, limit, message = "Object exceeds the per-file cap") {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, "EntityTooLarge", message));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!failed) reject(error);
    });
  });
}

/** A JSON object body (empty means {}); anything else is the caller's mistake, so a 400, not a 500. */
async function readJson(req) {
  const text = (await readBody(req, 1_048_576, "Request body is too large")).toString("utf8");
  if (!text.trim()) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "InvalidJson", "Request body is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "InvalidJson", "Request body must be a JSON object");
  }
  return value;
}

/** decodeURIComponent, with a malformed escape (e.g. "%E0%A4%A") as a 400. */
function decodePart(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, "InvalidObjectName", "Path is not valid percent-encoding");
  }
}

function objectPath(pathname) {
  const prefix = "/v1/objects/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return { bucket: decodePart(rest), key: null };
  return {
    bucket: decodePart(rest.slice(0, slash)),
    key: decodePart(rest.slice(slash + 1)),
  };
}

/**
 * Unix time (seconds) of the newest backup in `dir`, from the manifest backup.mjs writes last, or 0
 * when no directory is configured or it holds no readable manifest.
 * @param {string | undefined} dir
 */
export async function lastBackupSeconds(dir) {
  if (!dir) return 0;
  try {
    const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
    const ms = Date.parse(manifest?.createdAt);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  } catch {
    return 0;
  }
}

/**
 * Node passes the request line's target through unchecked, and some (e.g. "//[") do not parse.
 * Call this inside the handler's try: a throw outside it would stop the process.
 */
function requestUrl(target) {
  try {
    return new URL(target || "/", "http://127.0.0.1");
  } catch {
    throw new HttpError(400, "InvalidRequest", "Request target is not valid");
  }
}

/**
 * True when the raw request path has a "." or ".." segment in any spelling. The URL parser resolves
 * those (and "%2e", and "\\" as a separator) without saying so, which would reach a different object
 * than the one named, so this looks at the target before parsing. Dots inside a name ("v1..2.pdf")
 * and in the query string are not segments.
 */
function hasDotSegment(target) {
  return target
    .split(/[?#]/, 1)[0]
    .replace(/[\t\n\r]/g, "")
    .replace(/%2e/gi, ".")
    .replace(/%2f|%5c|\\/gi, "/")
    .split("/")
    .some((part) => part === "." || part === "..");
}

export function createHandler(drive, options) {
  const metrics = options.metrics;
  const allowlist = options.corsOrigins ?? [];
  return async function handle(req, res) {
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    const cors = corsHeaders(origin, allowlist);
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, headers) => writeHead(status, { ...cors, ...(headers || {}) });
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      metrics?.request("drive", req.method, 204);
      return;
    }
    let status = 500;
    try {
      status = await route(drive, options, req, res, requestUrl(req.url));
    } catch (error) {
      status = error instanceof HttpError ? error.status : 500;
      if (error instanceof HttpError && error.quota) metrics?.quotaDenied();
      if (status === 401) metrics?.authFailure();
      if (status >= 500) {
        log("error", "drive error", applyGeoHook({ err: error.message }, requestHint(req), options.geo));
      }
      if (!res.headersSent) {
        const code = error instanceof HttpError ? error.code : "InternalError";
        const message = error instanceof HttpError ? error.message : "Internal error";
        sendJson(res, status, { error: { code, message } });
      }
    } finally {
      metrics?.request("drive", req.method, status);
    }
  };
}

async function route(drive, options, req, res, url) {
  if (hasDotSegment(req.url || "")) {
    throw new HttpError(400, "InvalidObjectName", "Object key is not allowed");
  }
  if (req.method === "GET" && url.pathname === "/healthz") {
    sendJson(res, 200, { ok: true, service: "cumulus-drive" });
    return 200;
  }
  if (req.method === "GET" && url.pathname === "/readyz") {
    // A database or storage that throws is "not ready" (503), not a server error (500).
    const check = async (name, probe) => {
      try {
        return await probe();
      } catch (error) {
        log("error", "drive not ready", applyGeoHook({ check: name, err: error.message }, requestHint(req), options.geo));
        return false;
      }
    };
    const dbOk = await check("database", async () => Number((await drive.db.query("select 1 as ok"))[0]?.ok) === 1);
    const storageOk = await check("storage", () => drive.storage.probe());
    const ready = Boolean(dbOk && storageOk);
    options.metrics?.set("cumulus_ready", ready ? 1 : 0);
    sendJson(res, ready ? 200 : 503, { ok: ready, driver: drive.storage.kind, database: drive.db.kind });
    return ready ? 200 : 503;
  }
  if (req.method === "GET" && url.pathname === "/metrics") {
    if (!options.metrics) {
      sendJson(res, 404, { error: "not_found" });
      return 404;
    }
    const counts = await drive.db.counts();
    options.metrics?.set("cumulus_tenants", counts.tenants);
    options.metrics?.set("cumulus_buckets", counts.buckets);
    options.metrics?.set("cumulus_objects", counts.objects);
    options.metrics?.set("cumulus_shares", counts.shares);
    options.metrics?.set("cumulus_bytes_stored", counts.bytes);
    options.metrics?.set("cumulus_last_backup_timestamp_seconds", await lastBackupSeconds(options.backupDir));
    send(res, 200, options.metrics.render(), { "content-type": "text/plain; version=0.0.4" });
    return 200;
  }
  if (req.method === "GET" && url.pathname === "/v1/limits") {
    sendJson(res, 200, {
      driver: drive.storage.kind,
      database: drive.db.kind,
      projectBytes: drive.limits.projectBytes,
      maxFileBytes: drive.limits.maxFileBytes,
      pausesWhenInactiveIfSwappedToSupabaseFreePlan: drive.limits.pausesWhenInactiveIfSwappedToSupabaseFreePlan,
      liveSupabase: false,
    });
    return 200;
  }
  if (req.method === "GET" && url.pathname === "/v1/shared") {
    const passwordHeader = req.headers["x-share-password"];
    const body = await drive.openShare(
      url.searchParams.get("shareId"),
      url.searchParams.get("exp"),
      url.searchParams.get("sig"),
      url.searchParams.get("password") || (Array.isArray(passwordHeader) ? passwordHeader[0] : passwordHeader),
    );
    send(res, 200, body.plaintext, fileHeaders(body.contentType));
    return 200;
  }
  if (req.method === "POST" && url.pathname === "/v1/tenants") {
    const principal = await authenticate(req, { ...options, allowBootstrap: true });
    if (principal.kind !== "bootstrap") throw new HttpError(403, "AccessDenied", "Bootstrap token required");
    const payload = await readJson(req);
    // Strings only: RegExp.test coerces, so ["cid_x"] or 12345 would otherwise pass and be stored as-is.
    if (typeof payload.name !== "string" || typeof payload.cid !== "string" || !NAME.test(payload.name) || !CID.test(payload.cid)) {
      throw new HttpError(400, "InvalidTenant", "Tenant name and cid are required");
    }
    const maxBytes = payload.quota?.maxBytes ?? drive.limits.defaultTenantBytes;
    const maxObjects = payload.quota?.maxObjects ?? drive.limits.defaultTenantObjects;
    if (!Number.isSafeInteger(maxBytes) || !Number.isSafeInteger(maxObjects) || maxBytes < 0 || maxObjects < 0) {
      throw new HttpError(400, "InvalidQuota", "Quota must be a non-negative integer");
    }
    if (maxBytes > drive.limits.projectBytes) {
      throw new HttpError(400, "InvalidQuota", "Tenant quota cannot exceed the project cap");
    }
    const id = newId("tn");
    try {
      await drive.db.insertTenant({
        id,
        name: payload.name,
        cid: payload.cid,
        maxBytes,
        maxObjects,
        createdAt: (options.now ?? (() => new Date()))().toISOString(),
      });
    } catch (error) {
      if (String(error.message).includes("UNIQUE") || error.code === "23505") {
        throw new HttpError(409, "TenantExists", "Tenant name or CID already exists");
      }
      throw error;
    }
    sendJson(res, 201, { id, name: payload.name, cid: payload.cid, maxBytes, maxObjects });
    return 201;
  }

  const principal = await authenticate(req, options);
  const purpose = req.headers["x-cumulus-purpose"];
  const purposeValue = Array.isArray(purpose) ? purpose[0] : purpose;
  if (principal.hintedTenant) {
    const tenant = await tenantFromCid(drive.db, principal.cid);
    if (principal.hintedTenant !== tenant.id) {
      throw new HttpError(403, "AccessDenied", "Tenant hint does not match the CID");
    }
  }

  if (req.method === "GET" && url.pathname === "/v1/usage") {
    requirePurpose(principal, purposeValue, "usage.get");
    const tenant = await tenantFromCid(drive.db, principal.cid);
    sendJson(res, 200, await drive.usage(tenant));
    return 200;
  }

  if (req.method === "POST" && url.pathname === "/v1/shares") {
    requirePurpose(principal, purposeValue, "share.create");
    const tenant = await tenantFromCid(drive.db, principal.cid);
    const payload = await readJson(req);
    const share = await drive.createShare(tenant, payload.bucket, payload.key, payload.ttlSeconds, {
      password: payload.password,
      maxDownloads: payload.maxDownloads,
    });
    sendJson(res, 201, share);
    return 201;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/v1/shares/")) {
    requirePurpose(principal, purposeValue, "share.revoke");
    const tenant = await tenantFromCid(drive.db, principal.cid);
    await drive.revokeShare(tenant, decodePart(url.pathname.slice("/v1/shares/".length)));
    send(res, 204, Buffer.alloc(0));
    return 204;
  }

  if (url.pathname === "/v1/parity") {
    const reading = req.method === "GET";
    if (!reading && req.method !== "POST") throw new HttpError(405, "MethodNotAllowed", "Method is not allowed");
    requirePurpose(principal, purposeValue, reading ? "parity.read" : "parity.write");
    const tenant = await tenantFromCid(drive.db, principal.cid);
    const payload = reading
      ? Object.fromEntries(url.searchParams)
      : await readJson(req);
    // GET only needs parity.read, so it may only read: trash/star/invite/restore-version are POST-only.
    if (reading && !PARITY_READ_OPS.has(payload.op)) {
      throw new HttpError(405, "MethodNotAllowed", "This parity operation needs POST");
    }
    const result = await runParity(drive, tenant, payload);
    sendJson(res, result.status, result.body);
    return result.status;
  }

  const located = objectPath(url.pathname);
  if (!located) throw new HttpError(404, "NotFound", "Unknown route");
  const tenant = await tenantFromCid(drive.db, principal.cid);

  if (req.method === "GET" && located.key === null) {
    requirePurpose(principal, purposeValue, "object.list");
    assertBucket(located.bucket);
    sendJson(res, 200, { objects: await drive.db.listObjects(tenant.id, located.bucket, url.searchParams.get("view") || "active") });
    return 200;
  }
  if (req.method === "GET" && located.key !== null) {
    requirePurpose(principal, purposeValue, "object.get");
    let body;
    const grantId = url.searchParams.get("grant");
    if (grantId !== null) {
      // "Shared with me" names the invite, so the caller's own file under the same key is not served instead.
      body = await readGranted(drive, principal.cid, located.bucket, located.key, grantId);
      if (!body) throw new HttpError(404, "NoSuchKey", "Object not found");
    } else {
      try {
        body = await drive.readObject(tenant.id, located.bucket, located.key);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        body = await readGranted(drive, principal.cid, located.bucket, located.key);
        if (!body) throw error;
      }
    }
    send(res, 200, body.plaintext, { ...fileHeaders(body.contentType), etag: `"${sha256(body.plaintext)}"` });
    return 200;
  }
  if (req.method === "PUT" && located.key !== null) {
    requirePurpose(principal, purposeValue, "object.put");
    const plaintext = await readBody(req, drive.limits.maxFileBytes);
    const meta = uploadMeta(req.headers);
    const saved = await drive.putObject(tenant, located.bucket, located.key, plaintext, meta.contentType, {
      keepVersion: meta.keepVersion,
      sealedName: meta.sealedName,
      previewClass: meta.previewClass,
    });
    sendJson(res, 200, saved);
    return 200;
  }
  if (req.method === "DELETE" && located.key !== null) {
    requirePurpose(principal, purposeValue, "object.delete");
    await drive.deleteObject(tenant, located.bucket, located.key);
    send(res, 204, Buffer.alloc(0));
    return 204;
  }
  throw new HttpError(405, "MethodNotAllowed", "Method is not allowed");
}
