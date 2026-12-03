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
