import { auth, authConfigured } from "@/lib/auth/server";
import { DEV_USER_ID } from "@/lib/auth/verify.server";
import { DriveError } from "@/lib/drive/errors";
import { acceptDisplayName, sanitizeDisplayName } from "@/lib/drive/magic";
import { isPreviewClass } from "@/lib/drive/preview-class";
import { listFolders } from "@/lib/drive/parity";
import {
  createShare,
  deleteObject,
  listObjects,
  listShares,
  quotaFor,
  readObject,
  readShared,
  revokeShare,
  uploadObject,
  type ListFilter,
} from "@/lib/drive/service";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function fail(err: unknown): Response {
  if (err instanceof DriveError) return json(err.status, { error: err.code, message: err.message });
  console.error("[drive]", err);
  return json(500, { error: "store_failed", message: "store_failed" });
}

/**
 * Read a request body as a JSON object. Malformed JSON, a non-object value
 * (null, an array, a number) or an oversized body is a 400/413, never a 500.
 */
export async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  // Counted in bytes while streaming: a chunked body has no content-length to check up front, and
  // string length counts UTF-16 units, not bytes.
  const raw = new TextDecoder().decode(await readUpTo(request, maxBytes));
  let value: unknown;
  try {
    value = JSON.parse(raw || "{}");
  } catch {
    throw new DriveError(400, "bad_json");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new DriveError(400, "bad_json");
  return value as Record<string, unknown>;
}

/**
 * A JSON body field that must be a number. Anything else (a numeric string, true, [3600]) is NaN,
 * so the service's integer checks refuse it instead of Number() quietly coercing it.
 */
export function jsonNumber(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

/**
 * A JSON body text field. A string is used as is and a missing (undefined/null) field takes `fallback`;
 * anything else (an object, array, number or boolean) is a 400 `bad_field` instead of String() turning
 * it into "[object Object]", "1,2" or "123" and storing that as a folder or file name.
 */
export function jsonText(value: unknown, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw new DriveError(400, "bad_field");
  return value;
}

/**
 * An optional JSON body id or class field: missing (undefined/null) is null, a string is used as is,
 * anything else is a 400 `bad_field`. Turning 123 or ["id"] into null would quietly create a new file
 * instead of a version, or a folder at the root instead of inside the one asked for.
 */
export function jsonOptionalText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new DriveError(400, "bad_field");
  return value;
}

function assertRequest(request: Request): void {
  const site = request.headers.get("sec-fetch-site");
  if (!site || site === "same-origin" || site === "none") return;
  const dest = request.headers.get("sec-fetch-dest");
  const top =
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.method === "GET" &&
    dest !== "object" &&
    dest !== "embed";
  if (top) return;
  throw new DriveError(403, "cross_site");
}

async function userId(request: Request): Promise<string> {
  assertRequest(request);
  if (!authConfigured) throw new DriveError(401, "unauthorized");
  // Read the session row, not the 5-minute signed session_data cache: a session revoked from
  // another device (op=revoke-session) or signed out must stop working on the next request.
  const session = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } });
  const id = session?.user?.id;
  if (!id || id === DEV_USER_ID) throw new DriveError(401, "unauthorized");
  return id;
}

async function readBounded(request: Request): Promise<Uint8Array> {
  if (!request.body) throw new DriveError(400, "empty_body");
  const out = await readUpTo(request, 26_214_400);
  if (out.byteLength === 0) throw new DriveError(400, "empty_body");
  return out;
}

/** The body as bytes, 413 as soon as it passes `cap` (declared or streamed). No body is empty. */
async function readUpTo(request: Request, cap: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > cap) {
    throw new DriveError(413, "too_large");
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new DriveError(413, "too_large");
    }
    chunks.push(step.value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * `attachment` with an ASCII `filename` and the real name in `filename*` (RFC 6266/5987). Header
 * values must be bytes, so a name such as "отчёт.txt" in a plain `filename` made the download throw.
 */
export function contentDisposition(name: string): string {
  const safe = sanitizeDisplayName(name).replace(/["\r\n\\]/g, "");
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  if (ascii === safe) return `attachment; filename="${safe}"`;
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * X-Display-Name. Header values must be bytes, so the console percent-encodes the name and says so
 * with `X-Display-Name-Encoding: uri` (a raw "отчёт.txt" made the browser refuse to send the upload).
 * Without that header the value is taken as is.
 */
function headerDisplayName(request: Request): string | null {
  const raw = request.headers.get("x-display-name");
  if (raw === null || request.headers.get("x-display-name-encoding")?.trim().toLowerCase() !== "uri") return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DriveError(400, "bad_display_name");
  }
}

function attachment(name: string, mediaType: string, bytes: Uint8Array): Response {
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": mediaType,
      "content-disposition": contentDisposition(name),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

export async function postObject(request: Request): Promise<Response> {
  try {
    const owner = await userId(request);
    const bytes = await readBounded(request);
    const preview = request.headers.get("x-preview-class")?.trim() ?? "";
    const folder = request.headers.get("x-folder-id")?.trim() ?? "";
    const versionOf = request.headers.get("x-version-of")?.trim() ?? "";
    const stored = await uploadObject({
      userId: owner,
      bytes,
      mediaType: request.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
      displayName: acceptDisplayName(headerDisplayName(request)),
      idempotencyKey: request.headers.get("idempotency-key")?.trim() ?? "",
      folderId: folder || null,
      versionOf: versionOf || null,
      previewClass: preview && isPreviewClass(preview) ? preview : null,
    });
    return json(201, stored);
  } catch (err) {
    return fail(err);
  }
}

export async function getObjects(request: Request): Promise<Response> {
  try {
    const owner = await userId(request);
    const url = new URL(request.url);
    const view = url.searchParams.get("view") ?? "";
    const filter: ListFilter = {
      trash: view === "trash",
      starred: view === "starred",
      photos: view === "photos",
      rooted: url.searchParams.has("folder"),
      folderId: url.searchParams.get("folder") || null,
      query: url.searchParams.get("q") ?? undefined,
    };
    const [objects, folders, quota] = await Promise.all([
      listObjects(owner, filter),
      listFolders(owner, {
        trash: view === "trash",
        rooted: url.searchParams.has("folder"),
            parentId: url.searchParams.get("folder") || null,
      }),
      quotaFor(owner),
    ]);
    return json(200, { objects, folders, quota });
  } catch (err) {
    return fail(err);
  }
}

export async function getObject(request: Request, objectId: string): Promise<Response> {
  try {
    const owner = await userId(request);
    const file = await readObject(owner, objectId);
    return attachment(file.meta.displayName, file.meta.mediaType, file.bytes);
  } catch (err) {
    return fail(err);
  }
}

export async function removeObject(request: Request, objectId: string): Promise<Response> {
  try {
    const owner = await userId(request);
    await deleteObject(owner, objectId);
    return json(200, { deleted: objectId });
  } catch (err) {
    return fail(err);
  }
}

export async function postShare(request: Request, objectId: string): Promise<Response> {
  try {
    const owner = await userId(request);
    const body = await readJsonObject(request, 64 * 1024);
    // A password that is not text (e.g. a number) must not quietly create an unprotected link.
    if (body.password != null && typeof body.password !== "string") throw new DriveError(400, "bad_password");
    const created = await createShare({
      userId: owner,
      objectId,
      consent: body.consent === true,
      expiresInSeconds: jsonNumber(body.expiresInSeconds),
      password: typeof body.password === "string" ? body.password : undefined,
      maxDownloads: body.maxDownloads == null ? null : jsonNumber(body.maxDownloads),
    });
    return json(201, created);
  } catch (err) {
    return fail(err);
  }
}

export async function getObjectShares(request: Request, objectId: string): Promise<Response> {
  try {
    const owner = await userId(request);
    return json(200, { shares: await listShares(owner, objectId) });
  } catch (err) {
    return fail(err);
  }
}

export async function removeShare(request: Request, shareId: string): Promise<Response> {
  try {
    const owner = await userId(request);
    await revokeShare(owner, shareId);
    return json(200, { revoked: shareId });
  } catch (err) {
    return fail(err);
  }
}

export async function getShared(request: Request): Promise<Response> {
  try {
    assertRequest(request);
    const header = request.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
    if (!token) throw new DriveError(401, "unauthorized");
    const file = await readShared(token, request.headers.get("x-share-password") ?? undefined);
    return attachment(file.meta.displayName, file.meta.mediaType, file.bytes);
  } catch (err) {
    return fail(err);
  }
}

export { userId as requireDriveUser };
