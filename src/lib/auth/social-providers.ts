/**
 * Social sign-in choices that Cumulus ID may offer, for STORE-LAUNCH-RULES §1.
 *
 * Google and Apple live inside the hosted Cumulus ID page. An app shows a direct
 * "Continue with Google" or "Sign in with Apple" button only when
 * `GET <issuer origin>/api/auth/providers` lists that provider. This module is the
 * fail-closed filter for that list: it keeps only the two known providers, in a fixed
 * order, and never returns a provider the server did not name. No provider outside
 * this list is ever offered (STORE-LAUNCH-RULES §0 removed the Amazon sign-in path).
 *
 * Dependency-free, so the client can import it. Not wired into any screen yet: the
 * direct buttons wait for the Cumulus ID `provider` hint on the authorize request.
 */

export const SOCIAL_PROVIDER_IDS = ["google", "apple"] as const;

export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

/**
 * Returns the social providers to show, in the order Google, Apple.
 *
 * `returned` is the parsed body of the providers endpoint. Only an array of strings is
 * read; any other shape (object, string, null) shows nothing. Matching is
 * case-insensitive and ignores surrounding whitespace. Duplicates appear once.
 */
export function visibleSocialProviders(returned: unknown): SocialProviderId[] {
  if (!Array.isArray(returned)) return [];
  const named = new Set<string>();
  for (const item of returned) {
    if (typeof item === "string") named.add(item.trim().toLowerCase());
  }
  return SOCIAL_PROVIDER_IDS.filter((id) => named.has(id));
}

/**
 * `<issuer origin>/api/auth/providers`. Only the origin of the issuer is used, so a
 * realm path (`/realms/cumulus`) is dropped. Returns null when the issuer is not a URL.
 */
export function socialProvidersUrl(issuer: string): string | null {
  try {
    return `${new URL(issuer.trim()).origin}/api/auth/providers`;
  } catch {
    return null;
  }
}

type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  json(): Promise<unknown>;
}>;

/**
 * Asks Cumulus ID which social providers it offers and returns only the ones this
 * app may show. Fails closed: a bad issuer, a network error, a non-OK status or a
 * body that is not JSON all return an empty list, so no social button appears.
 */
export async function loadVisibleSocialProviders(
  issuer: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<SocialProviderId[]> {
  const url = socialProvidersUrl(issuer);
  if (!url) return [];
  try {
    const res = await fetchImpl(url, { headers: { accept: "application/json" } });
    if (!res.ok) return [];
    return visibleSocialProviders(await res.json());
  } catch {
    return [];
  }
}
