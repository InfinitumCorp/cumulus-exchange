/** Browser client for the cloud-plane Drive handler mounted at /api/drive. */

export const DRIVE_API = "/api/drive";
export const DRIVE_BUCKET = "drive";

export type DrivePurpose = "drive.read" | "drive.write" | "drive.share";

export function driveHeaders(token: string, purpose: DrivePurpose): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "x-cumulus-purpose": purpose,
  };
}

export function driveObjectUrl(bucket: string, key?: string): string {
  const base = `${DRIVE_API}/v1/objects/${encodeURIComponent(bucket)}`;
  return key === undefined ? base : `${base}/${encodeURIComponent(key)}`;
}

export function previewShareHref(url: string): string {
  try {
    const parsed = new URL(url, "https://cloud.cumuluscloud.app");
    if (parsed.pathname === "/v1/shared") {
      return `${DRIVE_API}${parsed.pathname}${parsed.search}`;
    }
  } catch {
    return url;
  }
  return url;
}

/**
 * The reason a Drive call was refused, for the notice line. Reads the cloud
 * function's `{ error: { message } }` and the session store's `{ message }`;
 * anything else, or an unreadable body, gives the fallback.
 */
export async function refusalReason(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { message?: unknown; error?: { message?: unknown } } | null;
  const raw = typeof body?.error?.message === "string" ? body.error.message : typeof body?.message === "string" ? body.message : "";
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return fallback;
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

export type FileVersion = { id: string; sizeBytes: number; createdAt: string };

/**
 * The earlier versions of a file from a parity `versions` reply, in the server's order (newest
 * first). null for anything that is not a version list, so a garbled reply is never shown as
 * "No earlier version."; a row without an id is dropped, since it cannot be restored or deleted.
 */
export function parseVersions(body: unknown): FileVersion[] | null {
  const rows = (body as { versions?: unknown } | null | undefined)?.versions;
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row) => {
    const { id, size_bytes: size, created_at: at } = (row ?? {}) as { id?: unknown; size_bytes?: unknown; created_at?: unknown };
    if (typeof id !== "string" || !id) return [];
    const sizeBytes = Number(size);
    return [{ id, sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0, createdAt: typeof at === "string" ? at : "" }];
  });
}

export type Invite = { id: string; bucket: string; key: string; cid: string; role: string };

/**
 * The owner's live invites from a parity `grants` reply, newest first as the server sends them.
 * One row per person and file: revoking withdraws every invite of that person to that file, so a
 * second invite is not a separate thing to show. null for anything that is not a grant list, so a
 * garbled reply is never shown as "No one is invited."
 */
export function parseInvites(body: unknown): Invite[] | null {
  const rows = (body as { grants?: unknown } | null | undefined)?.grants;
  if (!Array.isArray(rows)) return null;
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const { id, bucket, object_key: key, grantee_cid: cid, role } = (row ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof bucket !== "string" || typeof key !== "string" || typeof cid !== "string") return [];
    const pair = JSON.stringify([bucket, key, cid]);
    if (seen.has(pair)) return [];
    seen.add(pair);
    return [{ id, bucket, key, cid, role: typeof role === "string" ? role : "" }];
  });
}

export type SharedFile = { id: string; bucket: string; key: string; role: string };

/**
 * Files other people invited the caller to, from a parity `shared` reply, newest invite first.
 * One row per owner and file, since a second invite to it opens the same thing. null for anything
 * that is not a grant list, so a garbled reply is never shown as "Nothing is shared with you."
 */
export function parseShared(body: unknown): SharedFile[] | null {
  const rows = (body as { grants?: unknown } | null | undefined)?.grants;
  if (!Array.isArray(rows)) return null;
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const { id, tenant_id: owner, bucket, object_key: key, role } = (row ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof bucket !== "string" || typeof key !== "string") return [];
    const file = JSON.stringify([owner, bucket, key]);
    if (seen.has(file)) return [];
    seen.add(file);
    return [{ id, bucket, key, role: typeof role === "string" ? role : "" }];
  });
}

/** The download URL for one shared file: the invite id keeps the caller's own file of that name out. */
export function sharedObjectUrl(file: SharedFile): string {
  return `${driveObjectUrl(file.bucket, file.key)}?grant=${encodeURIComponent(file.id)}`;
}
