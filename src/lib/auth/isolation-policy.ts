/**
 * Pure decision for Fetch-Metadata sibling isolation. No framework imports, so
 * it loads under plain strip-types and can be tested directly. The server
 * wrapper in `isolation.server.ts` reads the live request and throws on `false`.
 *
 * Allowed: no `Sec-Fetch-Site` (non-browser / SSR), same-origin, direct load
 * (`none`), and a top-level GET navigation that is not an object/embed fetch.
 * Everything else, including every scripted same-site or cross-site request,
 * is refused.
 */
export function isSameSiteRequestAllowed(
  method: string,
  headers: { get(name: string): string | null },
): boolean {
  const site = headers.get("sec-fetch-site");
  if (!site || site === "same-origin" || site === "none") return true;
  const dest = headers.get("sec-fetch-dest");
  const isTopLevelGet =
    headers.get("sec-fetch-mode") === "navigate" &&
    method === "GET" &&
    dest !== "object" &&
    dest !== "embed";
  return isTopLevelGet;
}
