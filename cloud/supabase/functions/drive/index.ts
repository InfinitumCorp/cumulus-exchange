import { createRemoteJWKSet, jwtVerify } from "npm:jose@6.2.9";
import { CID, CidError, cidAudiences, cidIssuer, cidJwksUrl, createCidVerifier, guardKeys } from "./cid.ts";
import { functionPath } from "./path.ts";
import { newTenantRow } from "./tenant.ts";
import { PARITY_READ_OPS, ParityError, SECURITY_REPORT, isShareId, purposeAllows, hashSharePassword, parseParity, parseShareOptions, sharePasswordLimiter, sharePasswordMatches, uploadMeta, viewFilter, type UploadMeta } from "./parity.ts";

/**
 * Cumulus Drive on Supabase Edge Functions.
 * CUMULUS_AUTH_MODE=cid (the default): people sign in with Cumulus://ID. The function
 * checks the Cumulus ID access token itself (see ./cid.ts); the verified sub is the cid.
 * PostgREST does not accept Cumulus ID tokens, so metadata calls use the service role,
 * and every query is filtered by the tenant row that matches the verified cid.
 * CUMULUS_AUTH_MODE=supabase (opt-in): Supabase Auth JWTs. Metadata is read through
 * PostgREST as the user so row level security applies, and cid is loaded from
 * cumulus.identities by the verified JWT sub. Writes use the service role: users
 * cannot write Drive rows directly.
 * The project-wide access token hook is not enabled. A cid claim on a Supabase token is ignored.
 * Blob keys match the Node S3 driver: tenants/<tenantId>/<blobId>
 * in the private bucket cumulus-drive. This file is not deployed by CI.
 */

const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const FILE_CAP = 50_000_000;
const STORAGE_BUCKET = "cumulus-drive";

class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function hostedSupabaseUrl() {
  return (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
}

function refuseLive(value: string) {
  const textValue = value.toLowerCase();
  const hit = ["supabase.co", "supabase.com", "ivqiskeziohbbtkcvlun", "pooler.supabase"].find((needle) => textValue.includes(needle));
  if (!hit) return;
  if (Deno.env.get("CUMULUS_ALLOW_SUPABASE") === "I-understand-this-touches-prod") return;
  // Hosted Edge Functions inject SUPABASE_URL; that is this project's runtime, not a local accident.
  if (hostedSupabaseUrl()) return;
  throw new Error(`Refusing live Supabase target (${hit})`);
}

const hosted = hostedSupabaseUrl();
const restUrl = (Deno.env.get("CUMULUS_REST_URL") ?? (hosted ? `${hosted}/rest/v1` : "http://kong:8000/rest/v1")).replace(/\/+$/, "");
const s3Endpoint = Deno.env.get("CUMULUS_S3_ENDPOINT") ?? "";
const jwksUrl = Deno.env.get("CUMULUS_JWKS_URL") ?? (hosted ? `${hosted}/auth/v1/.well-known/jwks.json` : "");
const issuer = Deno.env.get("CUMULUS_JWT_ISSUER") ?? (hosted ? `${hosted}/auth/v1` : "");
const anonKey = Deno.env.get("CUMULUS_ANON_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const serviceKey = Deno.env.get("CUMULUS_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const accessKey = Deno.env.get("CUMULUS_S3_ACCESS_KEY") ?? "";
const secretKey = Deno.env.get("CUMULUS_S3_SECRET_KEY") ?? "";
const region = Deno.env.get("CUMULUS_S3_REGION") ?? "local";
const shareSecret = Deno.env.get("CUMULUS_SHARE_SECRET") ?? "";
const publicBase = (Deno.env.get("CUMULUS_PUBLIC_BASE_URL") ?? "https://drive.cumuluscloud.app").replace(/\/+$/, "");
for (const value of [restUrl, s3Endpoint, jwksUrl, issuer]) refuseLive(value);
const authMode = Deno.env.get("CUMULUS_AUTH_MODE") || "cid";
if (authMode !== "cid" && authMode !== "supabase") throw new Error("CUMULUS_AUTH_MODE must be cid or supabase");
const jwks = authMode === "supabase" && jwksUrl ? guardKeys(createRemoteJWKSet(new URL(jwksUrl))) : null;
const verifyCid = authMode === "cid" ? cidVerifier() : null;

function cidVerifier() {
  const base = cidIssuer(Deno.env.get("CID_ISSUER"));
  return createCidVerifier({
    issuer: base,
    audiences: cidAudiences(Deno.env.get("CID_AUDIENCES")),
    keys: createRemoteJWKSet(new URL(cidJwksUrl(base, Deno.env.get("CID_JWKS_URL")))),
    jwtVerify: jwtVerify as never,
  });
}

/** `db` is the bearer and apikey for PostgREST reads: the user's own token in supabase mode, the service role in cid mode. */
type Principal = { cid: string; sub: string; purpose: string; hint: string | null; db: { token: string; key: string } };

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = functionPath(url.pathname);
  try {
    if (req.method === "GET" && path === "/healthz") return json(200, { ok: true, service: "cumulus-drive" });
    if (req.method === "GET" && path === "/v1/shared") return await shared(req, url);
    const principal = await verify(req);
    if (req.method === "GET" && path === "/v1/usage") return json(200, await usage(principal));
    if (req.method === "POST" && path === "/v1/shares") return json(201, await createShare(principal, (await jsonObject(req)) as Parameters<typeof createShare>[1]));
    if (req.method === "DELETE" && path.startsWith("/v1/shares/")) {
      await revokeShare(principal, decodePart(path.slice("/v1/shares/".length)));
      return new Response(null, { status: 204 });
    }
    if (path === "/v1/parity") return await parity(principal, req, url);
    const located = objectPath(path);
    if (!located) return json(404, { error: { code: "NotFound", message: "Unknown route" } });
    if (req.method === "PUT" && located.key) {
      return json(200, await putObject(principal, located.bucket, located.key, await readCapped(req, FILE_CAP, () => new ApiError(413, "EntityTooLarge", "Object exceeds the per-file cap")), uploadMeta(req.headers)));
    }
    if (req.method === "GET" && located.key) return await download(principal, located.bucket, located.key, url.searchParams.get("grant"));
    if (req.method === "GET" && !located.key) return json(200, await listObjects(principal, located.bucket, url.searchParams.get("view")));
    if (req.method === "DELETE" && located.key) {
      await deleteObject(principal, located.bucket, located.key);
      return new Response(null, { status: 204 });
    }
    return json(405, { error: { code: "MethodNotAllowed", message: "Method is not allowed" } });
  } catch (error) {
    const mapped = error instanceof ApiError ? error : new ApiError(500, "InternalError", "Internal error");
    if (!(error instanceof ApiError)) console.error(JSON.stringify({ msg: "drive error", err: error instanceof Error ? error.message : "unknown" }));
    return json(mapped.status, { error: { code: mapped.code, message: mapped.status === 500 ? "Internal error" : mapped.message } });
  }
});

function objectPath(path: string) {
  const prefix = "/v1/objects/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash < 0) return { bucket: decodePart(rest), key: null };
  return { bucket: decodePart(rest.slice(0, slash)), key: decodePart(rest.slice(slash + 1)) };
}

/** A malformed escape such as "%E0%A4%A" is the caller's mistake: 400, not a URIError 500. */
function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new ApiError(400, "InvalidObjectName", "Path is not valid percent-encoding");
  }
}

const JSON_CAP = 1_048_576;
/** No cache may keep a decrypted file, a signed share link or account data (as cloud/src/drive.mjs). */
const NO_STORE = "private, no-store";

/**
 * The request body, refused as soon as it passes `max` bytes (declared or streamed), so an
 * oversized upload is a 413 before it is buffered in the function's memory.
 */
async function readCapped(req: Request, max: number, tooLarge: () => ApiError): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > max) throw tooLarge();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return all;
}

/** A JSON object body; bad JSON, null, arrays and scalars are 400s (they used to surface as 500s). */
async function jsonObject(req: Request): Promise<Record<string, unknown>> {
  const bytes = await readCapped(req, JSON_CAP, () => new ApiError(413, "EntityTooLarge", "Body is too large"));
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ApiError(400, "InvalidBody", "Body must be JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "InvalidBody", "Body must be a JSON object");
  return value as Record<string, unknown>;
}

function assertBucket(bucket: string) {
  if (typeof bucket !== "string" || !BUCKET.test(bucket) || bucket.includes("..")) throw new ApiError(400, "InvalidBucketName", "Bucket name is not allowed");
}

function assertKey(key: string) {
  if (typeof key !== "string" || !key || key.length > 1024 || key.includes("\0") || key.includes("\\") || key.startsWith("/")) {
    throw new ApiError(400, "InvalidObjectName", "Object key is not allowed");
  }
  if (key.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new ApiError(400, "InvalidObjectName", "Object key is not allowed");
  }
}

function requirePurpose(principal: Principal, action: string) {
  if (!principal.purpose) throw new ApiError(403, "PurposeRequired", "x-cumulus-purpose is required");
  if (!purposeAllows(principal.purpose, action)) {
    throw new ApiError(403, "AccessDenied", "Purpose does not allow this action");
  }
}

async function verify(req: Request): Promise<Principal> {
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) throw new ApiError(401, "AccessDenied", "Missing bearer token");
  const token = header.slice(7).trim();
  const purpose = req.headers.get("x-cumulus-purpose") ?? "";
  const hint = req.headers.get("x-cumulus-tenant");
  if (verifyCid) {
    if (!serviceKey) throw new ApiError(500, "Config", "Drive auth is not configured");
    let cid: string;
    try {
      cid = await verifyCid(token);
    } catch (error) {
      if (error instanceof CidError) throw new ApiError(error.status, error.code, error.message);
      throw error;
    }
    return { cid, sub: cid, purpose, hint, db: { token: serviceKey, key: serviceKey } };
  }
  if (!jwks || !issuer || !anonKey) throw new ApiError(500, "Config", "Drive auth is not configured");
  let payload;
  try {
    // requiredClaims exp, as the Node verifier: a token with no expiry would be valid forever.
    payload = (await jwtVerify(token, jwks, { issuer, algorithms: ["ES256", "RS256"], requiredClaims: ["exp"] })).payload;
  } catch (error) {
    if (error instanceof CidError) throw new ApiError(error.status, error.code, error.message);
    throw new ApiError(401, "InvalidToken", "Supabase token was rejected");
  }
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (!SUB.test(sub)) throw new ApiError(401, "InvalidToken", "Subject is required");
  const rows = await rest(token, anonKey, `/identities?user_id=eq.${encodeURIComponent(sub)}&select=cid`);
  const cid = rows?.[0]?.cid;
  if (typeof cid !== "string" || !CID.test(cid)) throw new ApiError(401, "InvalidToken", "CID is not bound to this user");
  return { cid, sub, purpose, hint, db: { token, key: anonKey } };
}

async function tenant(principal: Principal) {
  const lookup = `/tenants?cid=eq.${encodeURIComponent(principal.cid)}&select=id,used_bytes,max_bytes`;
  let row = (await rest(principal.db.token, principal.db.key, lookup))?.[0];
  if (!row && verifyCid) {
    // cid mode: first use of Drive by a verified Cumulus ID gets the free tenant.
    // ignore-duplicates on cid makes a racing second request a no-op; read back either way.
    const fresh = newTenantRow(
      principal.cid,
      { maxBytes: Deno.env.get("CUMULUS_FREE_MAX_BYTES"), maxObjects: Deno.env.get("CUMULUS_FREE_MAX_OBJECTS") },
      hex(crypto.getRandomValues(new Uint8Array(12))),
      new Date(),
    );
    await rest(principal.db.token, principal.db.key, "/tenants?on_conflict=cid", {
      method: "POST",
      headers: { prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(fresh),
    });
    row = (await rest(principal.db.token, principal.db.key, lookup))?.[0];
  }
  if (!row) throw new ApiError(403, "AccessDenied", "CID is not bound to a tenant");
  if (principal.hint && principal.hint !== row.id) throw new ApiError(403, "AccessDenied", "Tenant hint does not match the CID");
  return row as { id: string; used_bytes: number | string; max_bytes: number | string };
}

async function usage(principal: Principal) {
  requirePurpose(principal, "usage.get");
  const row = await tenant(principal);
  return { usedBytes: Number(row.used_bytes), maxBytes: Number(row.max_bytes), maxFileBytes: FILE_CAP };
}

async function putObject(principal: Principal, bucket: string, key: string, bytes: Uint8Array, meta: UploadMeta) {
  requirePurpose(principal, "object.put");
  assertBucket(bucket);
  assertKey(key);
  if (bytes.byteLength > FILE_CAP) throw new ApiError(413, "EntityTooLarge", "Object exceeds the per-file cap");
  const owner = await tenant(principal);
  const where = `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}`;
  const blobId = hex(crypto.getRandomValues(new Uint8Array(16)));
  const sealed = await seal(bytes, `${owner.id}\n${blobId}`);
  const objectKey = `tenants/${owner.id}/${blobId}`;
  await s3("PUT", objectKey, sealed.ciphertext);
  const now = new Date().toISOString();
  const ciphertextSha = await sha256(sealed.ciphertext);
  const plaintextSha = await sha256(bytes);
  // PostgREST has no transaction here, so the write is a compare-and-set: an overwrite only swaps
  // the row whose bytes it just read, and a new file only inserts if the key is still free. A
  // writer that loses reads again and retries, so concurrent writes to one key neither orphan
  // bytes, drop a kept version nor skew used_bytes.
  let replaced: ObjectBytes | undefined;
  for (let attempt = 1; ; attempt++) {
    // Bytes charged with note_retained_bytes (the objects quota trigger only counts inserts and
    // deletes, so an in-place PATCH is accounted here), released again if the write fails.
    let retained = 0;
    let versionId: string | null = null;
    let writing = false;
    try {
      const existing = await rest(
        principal.db.token,
        principal.db.key,
        `${where}&select=blob_id,size_bytes,sha256,plaintext_sha256,content_type,envelope_json,created_at`,
      );
      const previous = existing?.[0] as ObjectBytes | undefined;
      replaced = previous;
      if (previous) {
        // An overwrite updates the row in place, as the Node server does: share links, grants, the
        // star and the folder stay with the file, and only the bytes and their metadata change.
        if (meta.keepVersion) {
          const history = await rest(
            principal.db.token,
            principal.db.key,
            `/versions?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&select=id`,
          );
          if ((history ?? []).length >= 20) throw new ApiError(409, "VersionLimit", "Version history is capped at 20; delete an earlier version in History first");
        }
        // Kept version: the old bytes stay on disk, so the new bytes are all extra. Plain overwrite:
        // only the difference. A charge that does not fit is refused (403 QuotaExceeded) before
        // anything changes, so a failed overwrite leaves the existing file as it was.
        const delta = meta.keepVersion ? bytes.byteLength : bytes.byteLength - Number(previous.size_bytes);
        await retainBytes(owner.id, delta);
        retained = delta;
        if (meta.keepVersion) {
          versionId = `ver_${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
          await rest(principal.db.token, principal.db.key, "/versions", {
            method: "POST",
            headers: { prefer: "return=minimal" },
            body: JSON.stringify({
              id: versionId,
              tenant_id: owner.id,
              bucket,
              object_key: key,
              size_bytes: Number(previous.size_bytes),
              blob_id: previous.blob_id,
              sha256: previous.sha256,
              plaintext_sha256: previous.plaintext_sha256,
              content_type: previous.content_type,
              envelope_json: previous.envelope_json,
              created_at: previous.created_at,
            }),
          });
        }
        const patch: Record<string, unknown> = {
          size_bytes: bytes.byteLength,
          blob_id: blobId,
          sha256: ciphertextSha,
          plaintext_sha256: plaintextSha,
          content_type: meta.contentType,
          envelope_json: JSON.stringify(sealed.envelope),
          created_at: now,
          // A new upload is live even when the file it replaces was in the trash.
          trashed_at: null,
        };
        if (meta.previewClass) patch.preview_class = meta.previewClass;
        if (meta.sealedName) patch.sealed_name = meta.sealedName;
        writing = true;
        const swapped = await rest(principal.db.token, principal.db.key, `${where}&blob_id=eq.${encodeURIComponent(previous.blob_id)}`, {
          method: "PATCH",
          headers: { prefer: "return=representation" },
          body: JSON.stringify(patch),
        });
        if (!Array.isArray(swapped) || swapped.length === 0) throw writeConflict();
      } else {
        writing = true;
        await rest(principal.db.token, principal.db.key, "/objects", {
          method: "POST",
          headers: { prefer: "return=minimal" },
          body: JSON.stringify({
            tenant_id: owner.id,
            bucket,
            object_key: key,
            size_bytes: bytes.byteLength,
            blob_id: blobId,
            sha256: ciphertextSha,
            plaintext_sha256: plaintextSha,
            content_type: meta.contentType,
            preview_class: meta.previewClass,
            sealed_name: meta.sealedName,
            envelope_json: JSON.stringify(sealed.envelope),
            created_at: now,
          }),
        });
      }
      break;
    } catch (error) {
      const conflict = error instanceof ApiError && error.code === "WriteConflict";
      // A write can fail after it was applied (lost response). Unless the live row is known not to
      // hold the new bytes, keep them, their version copy and the charge: deleting could lose the file.
      if (writing && !conflict) {
        const live = await rest(principal.db.token, principal.db.key, `${where}&select=blob_id`).catch(() => null);
        if (!live || live[0]?.blob_id === blobId) throw error;
      }
      if (versionId) {
        await rest(serviceKey, serviceKey, `/versions?id=eq.${encodeURIComponent(versionId)}`, { method: "DELETE" }).catch(() => undefined);
      }
      if (retained) await retainBytes(owner.id, -retained).catch(() => undefined);
      if (conflict && attempt < 5) continue;
      await s3("DELETE", objectKey).catch(() => undefined);
      throw error;
    }
  }
  // A plain overwrite no longer needs the old bytes; a kept version still points at them.
  if (replaced && !meta.keepVersion) await s3("DELETE", `tenants/${owner.id}/${replaced.blob_id}`).catch(() => undefined);
  await activity(principal, owner.id, "upload", key);
  return { size: bytes.byteLength, sha256: plaintextSha };
}

function writeConflict() {
  return new ApiError(409, "WriteConflict", "The file changed during the upload; try again");
}

/** `grantId` reads the file that one invite names ("shared with me"), never the caller's own. */
async function download(principal: Principal, bucket: string, key: string, grantId: string | null) {
  requirePurpose(principal, "object.get");
  assertBucket(bucket);
  assertKey(key);
  if (grantId === null) {
    const owner = await tenant(principal);
    const rows = await rest(principal.db.token, principal.db.key, `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&select=blob_id,envelope_json,content_type,sha256,plaintext_sha256`);
    const own = await serveCurrent(owner.id, async () => (rows?.[0] ? rows[0] : undefined), async () =>
      (await rest(principal.db.token, principal.db.key, `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&select=blob_id,envelope_json,content_type,sha256,plaintext_sha256`))?.[0]);
    if (own) return own;
  }
  // One person can hold grants on the same bucket/key from several owners: serve the newest grant
  // whose file is still live, not whichever came first (that owner may have trashed or removed it).
  const grants = ((await rest(
    serviceKey,
    serviceKey,
    `/grants?grantee_cid=eq.${encodeURIComponent(principal.cid)}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&revoked_at=is.null${grantId === null ? "" : `&id=eq.${encodeURIComponent(grantId)}`}&select=tenant_id&order=created_at.desc&limit=50`,
  )) ?? []) as { tenant_id: string }[];
  for (const tenantId of new Set(grants.map((grant) => grant.tenant_id))) {
    const readShared = async () => (await rest(
      serviceKey,
      serviceKey,
      `/objects?tenant_id=eq.${encodeURIComponent(tenantId)}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&trashed_at=is.null&select=blob_id,envelope_json,content_type,sha256,plaintext_sha256`,
    ))?.[0];
    const served = await serveCurrent(tenantId, readShared);
    if (served) return served;
  }
  throw new ApiError(404, "NoSuchKey", "Object not found");
}

/** One list view: active (default), trash, starred or photos (see parity.ts viewFilter). */
async function listObjects(principal: Principal, bucket: string, view: string | null) {
  requirePurpose(principal, "object.list");
  assertBucket(bucket);
  const owner = await tenant(principal);
  const rows = await restAll(principal.db.token, principal.db.key, `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}${viewFilter(view)}&select=object_key,size_bytes,content_type,created_at,starred,trashed_at,preview_class,sealed_name&order=object_key.asc`);
  return { objects: rows };
}

async function deleteObject(principal: Principal, bucket: string, key: string) {
  requirePurpose(principal, "object.delete");
  assertBucket(bucket);
  assertKey(key);
  const owner = await tenant(principal);
  const match = `tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}`;
  // PostgREST has no transaction here, so the row is removed only while it still holds the bytes
  // read above it. An overwrite in between makes the delete start again, so the new bytes and any
  // version it kept are removed too instead of being orphaned.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const rows = await rest(principal.db.token, principal.db.key, `/objects?${match}&select=blob_id`);
    if (!rows?.[0]) throw new ApiError(404, "NoSuchKey", "Object not found");
    const blobId = rows[0].blob_id as string;
    const versions = await rest(serviceKey, serviceKey, `/versions?${match}&select=id`);
    for (const { id } of versions ?? []) {
      // Only the delete that actually removes a version row releases its bytes. A row pointing at
      // the live bytes was never charged on its own, and those bytes go with the object below.
      const [version] = (await rest(serviceKey, serviceKey, `/versions?id=eq.${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { prefer: "return=representation" },
      })) ?? [];
      if (!version || version.blob_id === blobId) continue;
      await retainBytes(owner.id, -Number(version.size_bytes));
      await s3("DELETE", `tenants/${owner.id}/${version.blob_id}`).catch(() => undefined);
    }
    await rest(principal.db.token, principal.db.key, `/shares?${match}`, { method: "DELETE" });
    await rest(principal.db.token, principal.db.key, `/grants?${match}`, { method: "DELETE" });
    const removed = await rest(principal.db.token, principal.db.key, `/objects?${match}&blob_id=eq.${encodeURIComponent(blobId)}`, {
      method: "DELETE",
      headers: { prefer: "return=representation" },
    });
    if (!removed?.length) continue;
    // Again, now the row is gone: a link or grant created after the first sweep, while the file
    // still existed, would otherwise open whatever is uploaded under this key next.
    await rest(principal.db.token, principal.db.key, `/shares?${match}`, { method: "DELETE" });
    await rest(principal.db.token, principal.db.key, `/grants?${match}`, { method: "DELETE" });
    await s3("DELETE", `tenants/${owner.id}/${blobId}`).catch(() => undefined);
    await activity(principal, owner.id, "delete", key);
    return;
  }
  throw new ApiError(409, "WriteConflict", "The file changed during the delete; try again");
}

async function createShare(principal: Principal, body: { bucket?: string; key?: string; ttlSeconds?: number; password?: unknown; maxDownloads?: unknown }) {
  requirePurpose(principal, "share.create");
  const bucket = body.bucket ?? "";
  const key = body.key ?? "";
  assertBucket(bucket);
  assertKey(key);
  let options: ReturnType<typeof parseShareOptions>;
  try {
    options = parseShareOptions(body);
  } catch (error) {
    if (error instanceof ParityError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
  const { ttlSeconds, password, maxDownloads } = options;
  const owner = await tenant(principal);
  const rows = await rest(principal.db.token, principal.db.key, `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}&select=blob_id,trashed_at`);
  // A trashed file serves no links, so a new link for it would only ever 404: refuse it, as invites are.
  if (!rows?.[0] || rows[0].trashed_at) throw new ApiError(404, "NoSuchKey", "Object not found");
  const id = `shr_${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const passwordHash = password ? await hashSharePassword(password) : null;
  await rest(principal.db.token, principal.db.key, "/shares", {
    method: "POST",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({
      id,
      tenant_id: owner.id,
      bucket,
      object_key: key,
      expires_at: new Date(exp * 1000).toISOString(),
      revoked_at: null,
      created_at: new Date().toISOString(),
      password_hash: passwordHash,
      max_downloads: maxDownloads,
      download_count: 0,
    }),
  });
  await dropIfFileDeleted(principal, `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}`, `/shares?id=eq.${id}`);
  const sig = await hmacHex(text(shareSecret), `${id}.${exp}`);
  await activity(principal, owner.id, "share", key);
  return {
    shareId: id,
    expiresAt: new Date(exp * 1000).toISOString(),
    hasPassword: Boolean(passwordHash),
    maxDownloads,
    url: `${publicBase}/v1/shared?shareId=${encodeURIComponent(id)}&exp=${exp}&sig=${sig}`,
  };
}

/**
 * Run after writing a share link or grant. PostgREST has no transaction here, so the file may have
 * been deleted since it was checked, and the delete may have run before the row existed. Such a row
 * is removed again: it would open whatever is uploaded under the same key next.
 */
async function dropIfFileDeleted(principal: Principal, file: string, row: string) {
  const rows = await rest(principal.db.token, principal.db.key, `${file}&select=blob_id`);
  if (rows?.[0]) return;
  await rest(principal.db.token, principal.db.key, row, { method: "DELETE" });
  throw new ApiError(404, "NoSuchKey", "Object not found");
}

/** Revoke one of the caller's share links, as the Node server does: later opens of it fail. */
async function revokeShare(principal: Principal, shareId: string) {
  requirePurpose(principal, "share.revoke");
  if (!isShareId(shareId)) throw new ApiError(404, "NoSuchShare", "Share not found");
  const owner = await tenant(principal);
  const rows = await rest(principal.db.token, principal.db.key, `/shares?id=eq.${encodeURIComponent(shareId)}&tenant_id=eq.${owner.id}`, {
    method: "PATCH",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
  if (!Array.isArray(rows) || rows.length === 0) throw new ApiError(404, "NoSuchShare", "Share not found");
}

/** Star, trash, restore, versions, activity and security for the console's cloud Drive. */
async function parity(principal: Principal, req: Request, url: URL) {
  if (req.method !== "GET" && req.method !== "POST") throw new ApiError(405, "MethodNotAllowed", "Method is not allowed");
  let body: Record<string, unknown> | null = null;
  if (req.method === "POST") {
    body = await jsonObject(req);
  }
  let call;
  try {
    call = parseParity(req.method, url.searchParams, body);
  } catch (error) {
    if (error instanceof ParityError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
  requirePurpose(principal, PARITY_READ_OPS.has(call.op) ? "parity.read" : "parity.write");
  if (call.op === "security") return json(200, SECURITY_REPORT);
  const owner = await tenant(principal);
  if (call.op === "activity") {
    const events = await rest(principal.db.token, principal.db.key, `/activity?tenant_id=eq.${owner.id}&select=id,action,object_key,at&order=at.desc&limit=50`);
    return json(200, { events: events ?? [] });
  }
  if (call.op === "shared") {
    const grants = (await restAll(serviceKey, serviceKey, `/grants?grantee_cid=eq.${encodeURIComponent(principal.cid)}&revoked_at=is.null&select=id,tenant_id,bucket,object_key,role&order=created_at.desc,id.asc`)) as { tenant_id: string; bucket: string; object_key: string }[];
    // A file in its owner's trash is not shared while it is there, so it is not listed (or named).
    const trashed = new Set<string>();
    for (const tenantId of new Set(grants.map((g) => g.tenant_id))) {
      const rows = await restAll(serviceKey, serviceKey, `/objects?tenant_id=eq.${encodeURIComponent(tenantId)}&trashed_at=not.is.null&select=bucket,object_key&order=bucket.asc,object_key.asc`);
      for (const row of rows) trashed.add(`${tenantId}\n${row.bucket}\n${row.object_key}`);
    }
    return json(200, { grants: grants.filter((g) => !trashed.has(`${g.tenant_id}\n${g.bucket}\n${g.object_key}`)) });
  }
  if (call.op === "grants") {
    // The owner's live invites, so each one can be withdrawn (see cloud/src/parity.mjs).
    const grants = await restAll(principal.db.token, principal.db.key, `/grants?tenant_id=eq.${owner.id}&revoked_at=is.null&select=id,bucket,object_key,grantee_cid,role,created_at&order=created_at.desc,id.asc`);
    return json(200, { grants });
  }
  if (call.op === "revoke-invite") {
    await revokeInvite(principal, owner.id, call.id);
    return json(200, { ok: true });
  }
  assertBucket(call.bucket);
  assertKey(call.key);
  const where = `/objects?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(call.bucket)}&object_key=eq.${encodeURIComponent(call.key)}`;
  const rows = await rest(principal.db.token, principal.db.key, `${where}&select=object_key,size_bytes,blob_id,sha256,plaintext_sha256,content_type,envelope_json,created_at,trashed_at`);
  if (!rows?.[0]) throw new ApiError(404, "NoSuchKey", "Object not found");
  if (call.op === "versions") {
    const versions = await rest(principal.db.token, principal.db.key, `/versions?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(call.bucket)}&object_key=eq.${encodeURIComponent(call.key)}&select=id,size_bytes,content_type,created_at&order=created_at.desc`);
    return json(200, { versions: versions ?? [] });
  }
  if (call.op === "invite") {
    // A file in its owner's trash is not shared while it is there; invite after restoring it.
    if (rows[0].trashed_at) throw new ApiError(404, "NoSuchKey", "Object not found");
    if (call.cid === principal.cid) throw new ApiError(400, "InvalidCid", "Cannot invite the owner");
    // Inviting someone again changes their role. A second row would list the file twice.
    const [live] = (await rest(principal.db.token, principal.db.key, `/grants?tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(call.bucket)}&object_key=eq.${encodeURIComponent(call.key)}&grantee_cid=eq.${encodeURIComponent(call.cid)}&revoked_at=is.null`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ role: call.role }),
    })) ?? [];
    if (live) {
      await activity(principal, owner.id, "invite", call.key);
      return json(201, { id: live.id, role: call.role, cid: call.cid });
    }
    const id = `gr_${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
    await rest(principal.db.token, principal.db.key, "/grants", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({
        id,
        tenant_id: owner.id,
        bucket: call.bucket,
        object_key: call.key,
        grantee_cid: call.cid,
        role: call.role,
        created_at: new Date().toISOString(),
        revoked_at: null,
      }),
    });
    await dropIfFileDeleted(principal, where, `/grants?id=eq.${id}`);
    await activity(principal, owner.id, "invite", call.key);
    return json(201, { id, role: call.role, cid: call.cid });
  }
  if (call.op === "restore-version") {
    const found = await rest(principal.db.token, principal.db.key, `/versions?id=eq.${encodeURIComponent(call.versionId)}&tenant_id=eq.${owner.id}&bucket=eq.${encodeURIComponent(call.bucket)}&object_key=eq.${encodeURIComponent(call.key)}&select=id,size_bytes,blob_id,sha256,plaintext_sha256,content_type,envelope_json,created_at`);
    const version = found?.[0];
    if (!version) throw new ApiError(404, "NoSuchVersion", "Version not found");
    await restoreVersion(principal, owner.id, where, rows[0], version, call.bucket, call.key);
    await activity(principal, owner.id, "version", call.key);
    return json(200, { ok: true });
  }
  if (call.op === "delete-version") {
    await deleteVersion(principal, owner.id, where, call.versionId, call.bucket, call.key);
    return json(200, { ok: true });
  }
  const patch = call.op === "star"
    ? { starred: call.starred }
    : { trashed_at: call.op === "trash" ? new Date().toISOString() : null };
  await rest(principal.db.token, principal.db.key, where, {
    method: "PATCH",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify(patch),
  });
  await activity(principal, owner.id, call.op === "star" ? (call.starred ? "star" : "unstar") : call.op, call.key);
  return json(200, { ok: true });
}

/**
 * Withdraws an invite, together with every other invite of the same person to the same file: a
 * second one would otherwise keep the access the owner just withdrew.
 */
async function revokeInvite(principal: Principal, tenantId: string, grantId: string) {
  const { token, key } = principal.db;
  const rows = await rest(token, key, `/grants?id=eq.${grantId}&tenant_id=eq.${tenantId}&select=bucket,object_key,grantee_cid`);
  const grant = rows?.[0];
  if (!grant) throw new ApiError(404, "NoSuchGrant", "Invite not found");
  const match = `tenant_id=eq.${tenantId}&bucket=eq.${encodeURIComponent(grant.bucket)}&object_key=eq.${encodeURIComponent(grant.object_key)}&grantee_cid=eq.${encodeURIComponent(grant.grantee_cid)}`;
  await rest(token, key, `/grants?${match}&revoked_at=is.null`, {
    method: "PATCH",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
}

/**
 * Removes one kept version, freeing its history slot and bytes. Removing the row is the claim:
 * only the request that removes it releases anything, and a restore that finds it gone undoes
 * its swap (see restoreVersion).
 */
async function deleteVersion(principal: Principal, tenantId: string, where: string, versionId: string, bucket: string, key: string) {
  const { token, key: apikey } = principal.db;
  const at = `/versions?id=eq.${encodeURIComponent(versionId)}&tenant_id=eq.${tenantId}&bucket=eq.${encodeURIComponent(bucket)}&object_key=eq.${encodeURIComponent(key)}`;
  const [version] = (await rest(token, apikey, `${at}&select=blob_id,size_bytes`)) ?? [];
  if (!version) throw new ApiError(404, "NoSuchVersion", "Version not found");
  const live = await rest(token, apikey, `${where}&select=blob_id`);
  if (live?.[0]?.blob_id === version.blob_id) throw new ApiError(409, "VersionInUse", "This version is the current file");
  const removed = await rest(token, apikey, at, { method: "DELETE", headers: { prefer: "return=representation" } });
  if (!removed?.length) throw new ApiError(404, "NoSuchVersion", "Version not found");
  const others = await rest(token, apikey, `/versions?tenant_id=eq.${tenantId}&blob_id=eq.${encodeURIComponent(version.blob_id)}&select=id`);
  if (others?.length) return;
  await retainBytes(tenantId, -Number(version.size_bytes));
  await s3("DELETE", `tenants/${tenantId}/${version.blob_id}`).catch(() => undefined);
}

type ObjectBytes = { size_bytes: number | string; blob_id: string; sha256: string; plaintext_sha256: string; content_type: string; envelope_json: string; created_at: string };

/**
 * Makes a kept version the live file. PostgREST has no transaction here, so the order matters:
 * keep a copy of the live row, swap the file only if it is still the one copied, and drop the
 * restored version row last. A failure at any step leaves both generations reachable.
 */
async function restoreVersion(principal: Principal, tenantId: string, where: string, current: ObjectBytes, version: ObjectBytes & { id: string }, bucket: string, key: string) {
  const { token, key: apikey } = principal.db;
  const fields = (row: ObjectBytes) => ({
    size_bytes: Number(row.size_bytes),
    blob_id: row.blob_id,
    sha256: row.sha256,
    plaintext_sha256: row.plaintext_sha256,
    content_type: row.content_type,
    envelope_json: row.envelope_json,
    created_at: row.created_at,
  });
  // A version that already is the live file (an earlier restore could not drop its row) needs no copy.
  const copyId = version.blob_id === current.blob_id ? null : `ver_${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  if (copyId) {
    await rest(token, apikey, "/versions", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({ id: copyId, tenant_id: tenantId, bucket, object_key: key, ...fields(current) }),
    });
  }
  const dropRow = (id: string) => rest(token, apikey, `/versions?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
  try {
    const swapped = await rest(token, apikey, `${where}&blob_id=eq.${encodeURIComponent(current.blob_id)}`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ ...fields(version), trashed_at: null }),
    });
    if (!Array.isArray(swapped) || swapped.length === 0) {
      throw new ApiError(409, "RestoreConflict", "The file changed during the restore; try again");
    }
  } catch (error) {
    if (copyId) {
      // An error can arrive after the swap was applied, and then the copy is the only record of
      // the replaced file. Drop it only when the live row is known not to hold the version.
      const live = await rest(token, apikey, `${where}&select=blob_id`).catch(() => null);
      if (live && live[0]?.blob_id !== version.blob_id) await dropRow(copyId).catch(() => undefined);
    }
    throw error;
  }
  const dropped = await rest(token, apikey, `/versions?id=eq.${encodeURIComponent(version.id)}`, {
    method: "DELETE",
    headers: { prefer: "return=representation" },
  });
  if (copyId && !dropped?.length) {
    // delete-version removed it while this restore ran, and its bytes go with it: put the
    // replaced file back rather than leave the file pointing at them.
    const reverted = await rest(token, apikey, `${where}&blob_id=eq.${encodeURIComponent(version.blob_id)}`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify(fields(current)),
    });
    if (reverted?.length) await dropRow(copyId).catch(() => undefined);
    throw new ApiError(404, "NoSuchVersion", "Version not found");
  }
}

/** Best effort: an activity row that fails to write never fails the Drive call. */
async function activity(principal: Principal, tenantId: string, action: string, objectKey: string | null) {
  await rest(principal.db.token, principal.db.key, "/activity", {
    method: "POST",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({ id: `act_${hex(crypto.getRandomValues(new Uint8Array(8)))}`, tenant_id: tenantId, action, object_key: objectKey, at: new Date().toISOString() }),
  }).catch((error) => console.error(JSON.stringify({ msg: "activity", err: error instanceof Error ? error.message : "unknown" })));
}

/** Charge or release bytes that stay on disk outside the current object row. service_role only. */
async function retainBytes(tenantId: string, delta: number) {
  if (!delta) return;
  await rest(serviceKey, serviceKey, "/rpc/note_retained_bytes", {
    method: "POST",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({ p_tenant: tenantId, p_delta: delta }),
  });
}

// Wrong share-password guesses, per isolate (see sharePasswordLimiter).
const passwordGuesses = sharePasswordLimiter();

async function shared(req: Request, url: URL) {
  const shareId = url.searchParams.get("shareId") ?? "";
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!shareId || !Number.isInteger(exp) || !safeEqual(await hmacHex(text(shareSecret), `${shareId}.${exp}`), sig)) {
    throw new ApiError(403, "AccessDenied", "Share link is not valid");
  }
  if (Math.floor(Date.now() / 1000) > exp) throw new ApiError(403, "ExpiredToken", "Share link has expired");
  const shares = await rest(serviceKey, serviceKey, `/shares?id=eq.${encodeURIComponent(shareId)}&select=tenant_id,bucket,object_key,expires_at,revoked_at,password_hash,max_downloads,download_count`);
  const share = shares?.[0];
  if (!share || share.revoked_at || Date.parse(share.expires_at) !== exp * 1000) throw new ApiError(403, "AccessDenied", "Share link is not valid");
  // An empty ?password= falls through to the header, as on the Node server (cloud/src/drive.mjs).
  const supplied = url.searchParams.get("password") || req.headers.get("x-share-password") || "";
  if (share.password_hash) {
    const at = Date.now();
    try {
      // Counted before the slow PBKDF2 check, so parallel guesses cannot all slip past the lock.
      passwordGuesses.begin(shareId, supplied, at);
    } catch (error) {
      if (error instanceof ParityError) throw new ApiError(error.status, error.code, error.message);
      throw error;
    }
    if (!(await sharePasswordMatches(supplied, share.password_hash))) {
      throw new ApiError(401, "PasswordRequired", "Share password is required");
    }
    passwordGuesses.succeeded(shareId);
  }
  if (share.max_downloads != null && Number(share.download_count) >= Number(share.max_downloads)) {
    throw new ApiError(403, "DownloadLimit", "Share download limit was reached");
  }
  // A file in the trash stops serving its links; restoring it brings them back.
  const readLive = async () => {
    const rows = await rest(serviceKey, serviceKey, `/objects?tenant_id=eq.${share.tenant_id}&bucket=eq.${encodeURIComponent(share.bucket)}&object_key=eq.${encodeURIComponent(share.object_key)}&trashed_at=is.null&select=blob_id,envelope_json,content_type,sha256,plaintext_sha256`);
    if (!rows?.[0]) throw new ApiError(404, "NoSuchKey", "Object not found");
    return rows[0];
  };
  // Checked before counting, so a refused request does not use up a download.
  await readLive();
  const claimed = await countShareDownload(shareId, Number(share.download_count ?? 0), share.max_downloads == null ? null : Number(share.max_downloads));
  // Read again after the claim: the file may have been trashed or deleted in between, and the row
  // served must be the current one (same order as cloud/src/drive.mjs openShare). The response
  // is built in full before it is returned, so any failure here (file gone, storage down,
  // checksum or decryption error) served no byte and the claimed download is given back.
  try {
    const served = await serveCurrent(share.tenant_id, readLive);
    if (!served) throw new ApiError(404, "NoSuchKey", "Object not found");
    return served;
  } catch (error) {
    // A failed refund must not hide why the download failed; the link just stays stricter.
    if (claimed) await refundShareDownload(shareId).catch(() => undefined);
    throw error;
  }
}

/**
 * Counts one download of a share link. Each count is a compare-and-set on the count just read, so
 * concurrent downloads cannot all pass a stale limit check, and none of them is lost. When another
 * download counted first, the count is read again and the claim retried: a busy link with room
 * left is not refused, and an unlimited link still counts every download. 403 DownloadLimit once
 * the limit is reached. Returns whether this download was counted.
 */
async function countShareDownload(shareId: string, seen: number, max: number | null): Promise<boolean> {
  const at = `/shares?id=eq.${encodeURIComponent(shareId)}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (max != null && seen >= max) throw new ApiError(403, "DownloadLimit", "Share download limit was reached");
    // Only an unrevoked link can be claimed: a revoke landing between the read and this claim
    // makes the claim miss, and the re-read below refuses with AccessDenied.
    const claimed = await rest(serviceKey, serviceKey, `${at}&download_count=eq.${seen}&revoked_at=is.null`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ download_count: seen + 1 }),
    });
    if (Array.isArray(claimed) && claimed.length > 0) return true;
    const now = await rest(serviceKey, serviceKey, `${at}&select=download_count,revoked_at`);
    if (!now?.[0] || now[0].revoked_at) throw new ApiError(403, "AccessDenied", "Share link is not valid");
    seen = Number(now[0].download_count ?? 0);
  }
  // Still contended after several tries: a limited link refuses rather than over-serve; an
  // unlimited one serves the file (the count is statistics only).
  if (max != null) throw new ApiError(403, "DownloadLimit", "Share download limit was reached");
  return false;
}

/**
 * Gives back a claimed download that was never served. A compare-and-set like the claim; if it
 * keeps losing, the download stays counted, which can only make a limit stricter.
 */
async function refundShareDownload(shareId: string) {
  const at = `/shares?id=eq.${encodeURIComponent(shareId)}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = await rest(serviceKey, serviceKey, `${at}&select=download_count`);
    const count = Number(now?.[0]?.download_count ?? 0);
    if (count <= 0) return;
    const done = await rest(serviceKey, serviceKey, `${at}&download_count=eq.${count}`, {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ download_count: count - 1 }),
    });
    if (Array.isArray(done) && done.length > 0) return;
  }
}

type StoredRow = { blob_id: string; envelope_json: string; content_type: string; sha256: string; plaintext_sha256: string };

/**
 * Serves the file a row points at, or null when there is no row. An overwrite or delete can remove
 * the blob between reading the row and reading its bytes; when the row has moved on, serve what it
 * points at now. Same rule as readObject in cloud/src/drive.mjs. `first` is the initial read when
 * it differs from `read` (the row was already fetched).
 */
async function serveCurrent(tenantId: string, first: () => Promise<StoredRow | undefined>, read = first): Promise<Response | null> {
  let row = await first();
  for (let attempt = 1; row; attempt++) {
    try {
      return await plaintextResponse(tenantId, row);
    } catch (error) {
      if (attempt >= 5) throw error;
      const latest = await read();
      if (latest && latest.blob_id === row.blob_id) throw error;
      row = latest;
    }
  }
  return null;
}

async function plaintextResponse(tenantId: string, row: StoredRow) {
  const ciphertext = await s3("GET", `tenants/${tenantId}/${row.blob_id}`);
  if ((await sha256(ciphertext)) !== row.sha256) throw new ApiError(500, "ChecksumMismatch", "Stored bytes failed the checksum");
  const envelope = JSON.parse(row.envelope_json);
  const plaintext = await open(ciphertext, envelope, `${tenantId}\n${row.blob_id}`);
  if ((await sha256(plaintext)) !== row.plaintext_sha256) throw new ApiError(500, "ChecksumMismatch", "Decrypted bytes failed the checksum");
  return new Response(plaintext, { status: 200, headers: fileHeaders(row.content_type) });
}

/**
 * Headers for stored file bytes. The stored content type is whatever the uploader sent, and this
 * API is proxied onto the console's own host, so only types that cannot run script are served
 * inline; anything else (text/html, image/svg+xml, XML, JS) is a download, and nosniff stops the
 * browser from guessing its way back to HTML. Same rule as cloud/src/drive.mjs fileHeaders.
 */
const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|text\/csv|application\/json|video\/(mp4|webm)|audio\/(mpeg|ogg|wav|webm|mp4))$/;

function fileHeaders(contentType: string): Record<string, string> {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  const headers: Record<string, string> = { "content-type": contentType || "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": NO_STORE };
  if (!INLINE_TYPES.test(type)) headers["content-disposition"] = "attachment";
  return headers;
}

/**
 * Every row of a list read. PostgREST answers with at most `max_rows` rows (1000 by default) and
 * does not say that more exist, so ask for what follows until an answer comes back empty. `path`
 * needs an `order` that is unique per row, or pages could overlap.
 */
async function restAll(token: string, apikey: string, path: string) {
  const all = [];
  for (;;) {
    const offset: number = all.length;
    const page = (await rest(token, apikey, `${path}&offset=${offset}`)) ?? [];
    if (!page.length) return all;
    all.push(...page);
  }
}

/**
 * PostgREST. `token` and `apikey` are used for reads; every write goes as service_role, because
 * authenticated has SELECT only (migration 20261214180000). Callers filter writes by tenant.
 */
async function rest(token: string, apikey: string, path: string, init: RequestInit = {}) {
  const write = (init.method ?? "GET") !== "GET";
  if (write && !serviceKey) throw new ApiError(500, "Config", "Drive writes are not configured");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${write ? serviceKey : token}`);
  headers.set("apikey", write ? serviceKey : apikey);
  headers.set("accept-profile", "cumulus");
  headers.set("content-profile", "cumulus");
  headers.set("accept", "application/json");
  if (init.body) headers.set("content-type", "application/json");
  const response = await fetch(`${restUrl}${path}`, { ...init, headers });
  const raw = await response.text();
  const body = raw ? JSON.parse(raw) : null;
  if (!response.ok) {
    const code = body?.code;
    const message = String(body?.message ?? "");
    // A duplicate object key means another upload created the file first; putObject retries it.
    if (code === "23505" && path.startsWith("/objects")) throw writeConflict();
    if (code === "23514" && message.includes("quota")) throw new ApiError(403, "QuotaExceeded", "Tenant quota exceeded");
    if (code === "23514" && message.includes("file cap")) throw new ApiError(413, "EntityTooLarge", "Object exceeds the per-file cap");
    throw new ApiError(response.status === 401 ? 401 : 500, response.status === 401 ? "InvalidToken" : "InternalError", message || "Request failed");
  }
  return body;
}

async function s3(method: "PUT" | "GET" | "DELETE", key: string, body?: Uint8Array) {
  const endpoint = new URL(s3Endpoint);
  const parts = [STORAGE_BUCKET, ...key.split("/")].map(encodeURIComponent);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/${parts.join("/")}`;
  const amzdate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const datestamp = amzdate.slice(0, 8);
  const payload = body ?? new Uint8Array();
  const payloadHash = await sha256(payload);
  const signHost = Deno.env.get("CUMULUS_S3_SIGN_HOST") || endpoint.host;
  const canonicalHeaders = `host:${signHost}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzdate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [method, endpoint.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${datestamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzdate, scope, await sha256(text(canonical))].join("\n");
  const signature = await hmacHex(await signingKey(datestamp), stringToSign);
  const response = await fetch(endpoint, {
    method,
    headers: {
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzdate,
    },
    body: method === "PUT" && body ? own(body) : undefined,
  });
  if (!response.ok) {
    const detail = await response.text();
    const code = detail.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? "unknown";
    console.error(JSON.stringify({ msg: "s3", method, status: response.status, code }));
    throw new ApiError(500, "StorageError", "Object storage request failed");
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function signingKey(datestamp: string) {
  let key = await hmacRaw(text(`AWS4${secretKey}`), datestamp);
  key = await hmacRaw(key, region);
  key = await hmacRaw(key, "s3");
  return await hmacRaw(key, "aws4_request");
}

async function seal(plaintext: Uint8Array, aad: string) {
  const dek = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const dataKey = await crypto.subtle.importKey("raw", dek, "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: text(aad) }, dataKey, own(plaintext)));
  return {
    ciphertext: encrypted.slice(0, -16),
    envelope: { v: 1, alg: "AES-256-GCM", nonce: b64(nonce), tag: b64(encrypted.slice(-16)), wrappedDek: await wrapKey(dek) },
  };
}

async function open(ciphertext: Uint8Array, envelope: { v: number; alg: string; nonce: string; tag: string; wrappedDek: string }, aad: string) {
  if (!envelope || envelope.v !== 1 || envelope.alg !== "AES-256-GCM") throw new ApiError(500, "InvalidEnvelope", "Unsupported object envelope");
  const dek = await unwrapKey(envelope.wrappedDek);
  const dataKey = await crypto.subtle.importKey("raw", dek, "AES-GCM", false, ["decrypt"]);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(envelope.nonce), additionalData: text(aad) }, dataKey, concat(ciphertext, b64d(envelope.tag))));
  } catch {
    throw new ApiError(500, "DecryptFailed", "Object could not be decrypted");
  }
}

async function wrapKey(dek: Uint8Array) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", masterKey(), "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, own(dek)));
  return `v1:${b64(concat(concat(nonce, encrypted.slice(-16)), encrypted.slice(0, -16)))}`;
}

async function unwrapKey(packed: string) {
  if (!packed.startsWith("v1:")) throw new ApiError(500, "InvalidEnvelope", "Unsupported wrapped key");
  const raw = b64d(packed.slice(3));
  const key = await crypto.subtle.importKey("raw", masterKey(), "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, concat(raw.slice(28), raw.slice(12, 28))));
}

function masterKey() {
  const bytes = b64d(Deno.env.get("CUMULUS_KMS_MASTER_KEY") ?? "");
  if (bytes.byteLength !== 32) throw new ApiError(500, "Config", "Master key must be 32 bytes");
  return bytes;
}

async function hmacRaw(key: Uint8Array, value: string) {
  const cryptoKey = await crypto.subtle.importKey("raw", own(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, text(value)));
}

async function hmacHex(key: Uint8Array, value: string) {
  return hex(await hmacRaw(key, value));
}

async function sha256(bytes: Uint8Array) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes))));
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": NO_STORE } });
}

/** Web Crypto and fetch take ArrayBuffer-backed bytes; copy only if a view ever sits on shared memory. */
function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

function text(value: string) {
  return new TextEncoder().encode(value);
}

function b64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function b64d(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function hex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function concat(left: Uint8Array, right: Uint8Array) {
  const out = new Uint8Array(left.length + right.length);
  out.set(left);
  out.set(right, left.length);
  return out;
}

function safeEqual(left: string, right: string) {
  const a = text(left);
  const b = text(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
