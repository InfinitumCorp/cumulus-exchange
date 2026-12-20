/**
 * Pure Fetch-Metadata decision behind `assertSameSiteRequest` (isolation.server.ts).
 * Kept free of framework imports so it is testable with node --test.
 */
export function isBlockedCrossSiteRequest(request: Request): boolean {
  const h = request.headers;
  const site = h.get("sec-fetch-site");
  // Non-browser client (no header), the app's own origin, or a direct
  // (address-bar/bookmark) load are all fine.
  if (!site || site === "same-origin" || site === "none") return false;
  // A top-level GET navigation (e.g. the broker's OAuth callback redirect) is
  // fine even when it's cross-site; scripted requests never set navigate mode.
  const dest = h.get("sec-fetch-dest");
  const isTopLevelGet =
    h.get("sec-fetch-mode") === "navigate" &&
    request.method === "GET" &&
    dest !== "object" &&
    dest !== "embed";
  return !isTopLevelGet;
}
