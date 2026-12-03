/**
 * Account deletion request target for STORE-LAUNCH-RULES §2 (Apple 5.1.1(v), Google Play
 * account-deletion policy).
 *
 * This is the single source for the in-app "Delete account" action: where the request
 * goes and what the confirmation says. The public web page at
 * `landing/public/account/delete/index.html` offers the same request by email; a test
 * pins the two together so they cannot drift apart.
 *
 * Not mounted in any screen yet: the placement (Settings, then Account) is William's
 * decision, and the Cumulus ID deletion call lives outside this repo. Dependency-free,
 * so the client can import it.
 */

export const ACCOUNT_DELETION_EMAIL = "info@theinfinitumcorporation.com";
export const ACCOUNT_DELETION_SUBJECT = "Delete my Cumulus ID account";
export const ACCOUNT_DELETION_PAGE_PATH = "/account/delete";

/** `mailto:` request that the public deletion page also offers. */
export function accountDeletionMailto(): string {
  return `mailto:${ACCOUNT_DELETION_EMAIL}?subject=${encodeURIComponent(ACCOUNT_DELETION_SUBJECT)}`;
}

/**
 * Confirmation shown before any request is sent. It states that nothing is deleted until
 * the request is confirmed, and never asks for a password, PIN or verification code.
 */
export const ACCOUNT_DELETION_CONFIRMATION = {
  title: "Delete your account?",
  body:
    "This starts a request to delete your Cumulus ID account and the Cumulus data tied to it. " +
    "We reply to confirm the request before anything is deleted. " +
    "Do not send passwords, PINs or verification codes.",
  confirmLabel: "Request deletion",
  cancelLabel: "Cancel",
} as const;
