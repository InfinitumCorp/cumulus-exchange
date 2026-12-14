/**
 * Drive parity helpers for the hosted function: list views, upload metadata
 * headers and parity requests. Pure functions, so the Node tests cover them;
 * index.ts does the PostgREST calls. cloud/src/parity.mjs is the Node equivalent.
 *
 * Erasable TypeScript only: Node runs it with type stripping in the tests.
 */

import { CID } from "./cid.ts";

/**
 * What each Drive purpose may do; the same map as the Node server
 * (cloud/src/auth.mjs PURPOSE_ACTIONS). A drive.write token can read what it
 * writes there, so it can here too.
 */
export const PURPOSE_ACTIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "drive.read": Object.freeze(["object.get", "object.list", "usage.get", "parity.read"]),
  "drive.write": Object.freeze(["object.get", "object.list", "object.put", "object.delete", "usage.get", "parity.read", "parity.write"]),
  "drive.share": Object.freeze(["share.create", "share.revoke", "object.get", "object.list", "parity.read"]),
});

/** True when the purpose is a known Drive purpose whose map lists the action ("__proto__" and friends are not purposes). */
export function purposeAllows(purpose: unknown, action: string): boolean {
  return typeof purpose === "string" && Object.hasOwn(PURPOSE_ACTIONS, purpose) && PURPOSE_ACTIONS[purpose].includes(action);
}

/** Share ids this function and the Node server mint: "shr_" plus a short token. Anything else names no share. */
export function isShareId(value: unknown): value is string {
  return typeof value === "string" && /^shr_[A-Za-z0-9_-]{1,64}$/.test(value);
}

export const PREVIEW_CLASSES = ["image", "pdf", "text", "video", "note", "other"];
export const VIEWS = ["active", "trash", "starred", "photos"];
const VERSION_ID = /^ver_[a-f0-9]{16}$/;
const GRANT_ID = /^gr_[a-f0-9]{16}$/;

/** PostgREST filters for a list view. Unknown views fall back to active files. */
export function viewFilter(view: string | null): string {
  switch (view) {
    case "trash":
      return "&trashed_at=not.is.null";
    case "starred":
      return "&trashed_at=is.null&starred=is.true";
    case "photos":
      // An image counts by its preview class or its content type, as on the Node server
      // (cloud/src/db.mjs) and the console: an image uploaded without a preview class is still a photo.
      return "&trashed_at=is.null&or=(preview_class.eq.image,content_type.like.image/*)";
    default:
      return "&trashed_at=is.null";
  }
}

const MEDIA = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const SEALED = /^[A-Za-z0-9+/=_.:-]{1,2048}$/;

export type UploadMeta = { contentType: string; previewClass: string | null; sealedName: string | null; keepVersion: boolean };

/** Content type, preview class, sealed name, and whether the previous bytes stay. Anything malformed is dropped, not stored. */
export function uploadMeta(headers: { get(name: string): string | null }): UploadMeta {
  const rawType = (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const contentType = MEDIA.test(rawType) ? rawType : "application/octet-stream";
  const rawClass = (headers.get("x-cumulus-preview-class") ?? "").trim().toLowerCase();
  const previewClass = PREVIEW_CLASSES.includes(rawClass) ? rawClass : null;
  const rawSealed = (headers.get("x-cumulus-sealed-name") ?? "").trim();
  const sealedName = SEALED.test(rawSealed) ? rawSealed : null;
  const keep = (headers.get("x-cumulus-keep-version") ?? "").trim().toLowerCase();
  return { contentType, previewClass, sealedName, keepVersion: keep === "1" || keep === "true" };
}

export type ParityRequest =
  | { op: "star"; bucket: string; key: string; starred: boolean }
  | { op: "trash" | "restore"; bucket: string; key: string }
  | { op: "versions"; bucket: string; key: string }
  | { op: "restore-version" | "delete-version"; bucket: string; key: string; versionId: string }
  | { op: "activity" }
  | { op: "security" }
  | { op: "shared" }
  | { op: "grants" }
  | { op: "revoke-invite"; id: string }
  | { op: "invite"; bucket: string; key: string; cid: string; role: "viewer" | "editor" };

export class ParityError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Wrong share-password guesses per link, in this isolate (same rule as the Node servers): after
 * 10 wrong guesses inside 15 minutes the link answers 429 until the window ends. Only wrong
 * guesses count; asking without a password is how a viewer learns one is needed.
 */
export function sharePasswordLimiter(maxFailures = 10, windowMs = 15 * 60 * 1000, maxEntries = 10_000) {
  const failures = new Map<string, { count: number; until: number }>();
  return {
    /** Throws 429 TooManyAttempts while the link is locked. */
    check(shareId: string, at: number) {
      const tries = failures.get(shareId);
      if (tries && tries.until > at && tries.count >= maxFailures) {
        throw new ParityError(429, "TooManyAttempts", "Too many wrong passwords; try again later");
      }
    },
    failed(shareId: string, supplied: string, at: number) {
      if (!supplied) return;
      const tries = failures.get(shareId);
      if (tries && tries.until > at) {
        tries.count += 1;
        return;
      }
      if (failures.size >= maxEntries) {
        for (const [id, entry] of failures) if (entry.until <= at) failures.delete(id);
      }
      failures.set(shareId, { count: 1, until: at + windowMs });
    },
    /**
     * Check the lock and count this guess as wrong in one synchronous step, before the slow (async)
     * hash comparison. Counting only after the comparison let a burst of parallel guesses all pass
     * `check` before any of them was recorded. A right guess then clears the count (`succeeded`).
     */
    begin(shareId: string, supplied: string, at: number) {
      this.check(shareId, at);
      this.failed(shareId, supplied, at);
    },
    succeeded(shareId: string) {
      failures.delete(shareId);
    },
    get size() {
      return failures.size;
    },
  };
}

/**
 * Share-link options from a POST /v1/shares body, with the Node server's rules: ttl 1..900 s;
 * a password, when given, is a 4..128 character string (any other truthy value is refused rather
 * than dropped, which would hand out an unprotected link); maxDownloads, when given, is an
 * integer 1..10000 (strings and booleans are refused, not coerced).
 */
export function parseShareOptions(body: { ttlSeconds?: unknown; password?: unknown; maxDownloads?: unknown }): {
  ttlSeconds: number;
  password: string | null;
  maxDownloads: number | null;
} {
  const ttlSeconds = body.ttlSeconds;
  if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 900) {
    throw new ParityError(400, "InvalidTtl", "Share links expire in 1 to 900 seconds");
  }
  if (body.password && typeof body.password !== "string") {
    throw new ParityError(400, "InvalidPassword", "Share password is not valid");
  }
  const password = typeof body.password === "string" && body.password.length > 0 ? body.password : null;
  if (password && (password.length < 4 || password.length > 128)) {
    throw new ParityError(400, "InvalidPassword", "Share password is not valid");
  }
  const maxDownloads = body.maxDownloads ?? null;
  if (maxDownloads != null && (typeof maxDownloads !== "number" || !Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 10000)) {
    throw new ParityError(400, "InvalidLimit", "Download limit is not valid");
  }
  return { ttlSeconds, password, maxDownloads };
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Operations that only read (PARITY_READ_OPS in cloud/src/parity.mjs). Every other one changes data. */
export const PARITY_READ_OPS: ReadonlySet<string> = new Set(["versions", "shared", "grants", "activity", "security"]);

/** Validate a parity call. GET carries its fields in the query; POST carries a JSON body. */
export function parseParity(method: string, query: URLSearchParams, body: Record<string, unknown> | null): ParityRequest {
  const reading = method === "GET";
  const op = reading ? query.get("op") ?? "" : text(body?.op);
  // GET only needs parity.read, so it may only read, as on the Node server.
  if (reading && !PARITY_READ_OPS.has(op)) {
    throw new ParityError(405, "MethodNotAllowed", "This parity operation needs POST");
  }
  if (op === "activity" || op === "security" || op === "shared" || op === "grants") return { op };
  if (op === "revoke-invite") {
    const id = text(body?.id);
    if (!GRANT_ID.test(id)) throw new ParityError(404, "NoSuchGrant", "Invite not found");
    return { op, id };
  }
  const bucket = text(reading ? query.get("bucket") : body?.bucket);
  const key = text(reading ? query.get("key") : body?.key);
  if (op === "invite") {
    const role = text(body?.role);
    const cid = text(body?.cid);
    if (role !== "viewer" && role !== "editor") throw new ParityError(400, "InvalidRole", "Role must be viewer or editor");
    if (!CID.test(cid)) throw new ParityError(400, "InvalidCid", "Cumulus://ID is not valid");
    return { op, bucket, key, cid, role };
  }
  if (op === "restore-version" || op === "delete-version") {
    const versionId = text(body?.versionId);
    if (!VERSION_ID.test(versionId)) throw new ParityError(400, "NoSuchVersion", "Version not found");
    return { op, bucket, key, versionId };
  }
  if (op === "star") {
    const flag = body?.starred;
    return { op, bucket, key, starred: flag === true || flag === 1 || flag === "1" || flag === "true" };
  }
  if (op === "trash" || op === "restore" || op === "versions") return { op, bucket, key };
  throw new ParityError(404, "NotFound", "Unknown parity operation");
}

const PBKDF2_ITERATIONS = 100_000;

/** Share passwords are hashed before they are stored. The password itself is not kept. */
export async function hashSharePassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await deriveBits(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}

/** A missing password and a wrong password both fail. The stored hash is never compared in the clear. */
export async function sharePasswordMatches(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const salt = b64d(parts[2]);
  const expected = b64d(parts[3]);
  const actual = new Uint8Array(await deriveBits(password, salt, iterations));
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

async function deriveBits(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", salt: own(salt), iterations, hash: "SHA-256" }, key, 256);
}

function utf8(value: string) {
  return new TextEncoder().encode(value);
}

function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

function b64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function b64d(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

/** What the hosted Drive says about features that live elsewhere. */
export const SECURITY_REPORT = {
  twoFactor: "deferred",
  securityKeys: "deferred",
  authority: "id.cumuluscloud.app",
  sync: "deferred",
  mail: "deferred",
  versions: "kept",
  grants: "cid",
  reason:
    "2FA and security keys stay at Cumulus://ID. This Drive keeps up to 20 earlier copies of each file and stores a grant when you invite another Cumulus ID. Desktop sync and mail delivery are not part of this host.",
};
