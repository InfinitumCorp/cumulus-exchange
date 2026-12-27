/**
 * Pure Fetch-Metadata decision behind `assertSameSiteRequest` (see
 * `isolation.server.ts`). Kept dependency-free so it can be unit tested.
 * Returns true when the request must be blocked as a scripted cross-site /
 * same-site-sibling request.
 */
export function isBlockedCrossSiteRequest(
  headers: Pick<Headers, "get">,
  method: string,
): boolean {
  const site = headers.get("sec-fetch-site");
  // Non-browser client (no header), the app's own origin, or a direct
  // (address-bar/bookmark) load are all fine.
  if (!site || site === "same-origin" || site === "none") return false;
  // A top-level GET navigation (e.g. the broker's OAuth callback redirect) is
  // fine even when it's cross-site; scripted requests never set navigate mode.
  const dest = headers.get("sec-fetch-dest");
  const isTopLevelGet =
    headers.get("sec-fetch-mode") === "navigate" &&
    method === "GET" &&
    dest !== "object" &&
    dest !== "embed";
  return !isTopLevelGet;
}
