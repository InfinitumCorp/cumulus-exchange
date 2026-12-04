import { useState } from "react";
import { useCurrentUser } from "@/lib/auth/use-current-user";
import {
  ACCOUNT_DELETION_CONFIRMATION,
  ACCOUNT_DELETION_NEXT_STEPS,
  ACCOUNT_DELETION_WEB_URL,
  PRIVACY_POLICY_URL,
  accountDeletionMailto,
} from "@/lib/auth/account-deletion";

/**
 * In-app legal row (STORE-LAUNCH-RULES §2 and §3): the privacy policy link, and for a
 * signed-in person the Delete account request. It sits at the end of the scrolling
 * content, so the shell layout does not change.
 *
 * Delete account opens the confirmation first. Confirming opens the request email
 * (the existing request target) and says what happens next. Nothing is deleted here.
 */
export function LegalFooter() {
  const current = useCurrentUser();
  // The dev fallback (auth disabled) has no real account to delete.
  const user = current && !current.isDevFallback ? current : null;
  const [confirming, setConfirming] = useState(false);
  const [requested, setRequested] = useState(false);

  return (
    <footer className="legal-footer" aria-label="Legal">
      <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer">
        Privacy policy
      </a>
      {user && !confirming && !requested ? (
        <button type="button" className="btn-quiet" onClick={() => setConfirming(true)}>
          Delete account
        </button>
      ) : null}
      {user && confirming ? (
        <div className="legal-footer-confirm" role="alertdialog" aria-labelledby="delete-account-title">
          <p id="delete-account-title" className="font-medium">{ACCOUNT_DELETION_CONFIRMATION.title}</p>
          <p>{ACCOUNT_DELETION_CONFIRMATION.body}</p>
          <div className="actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setConfirming(false);
                setRequested(true);
                window.location.href = accountDeletionMailto();
              }}
            >
              {ACCOUNT_DELETION_CONFIRMATION.confirmLabel}
            </button>
            <button type="button" className="btn-quiet" onClick={() => setConfirming(false)}>
              {ACCOUNT_DELETION_CONFIRMATION.cancelLabel}
            </button>
          </div>
        </div>
      ) : null}
      {user && requested ? (
        <p role="status">
          {ACCOUNT_DELETION_NEXT_STEPS}{" "}
          <a href={ACCOUNT_DELETION_WEB_URL} target="_blank" rel="noopener noreferrer">
            Or request deletion on the web
          </a>
        </p>
      ) : null}
    </footer>
  );
}
