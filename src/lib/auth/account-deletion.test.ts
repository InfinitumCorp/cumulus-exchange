import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCOUNT_DELETION_CONFIRMATION,
  ACCOUNT_DELETION_EMAIL,
  ACCOUNT_DELETION_PAGE_PATH,
  ACCOUNT_DELETION_SUBJECT,
  accountDeletionMailto,
} from "./account-deletion.ts";

// STORE-LAUNCH-RULES §2: the in-app Delete account request must match the public web
// deletion page, and its confirmation must never ask for credentials.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const publicPage = readFileSync(
  path.join(repoRoot, "landing/public/account/delete/index.html"),
  "utf8",
);

describe("in-app account deletion request (STORE-LAUNCH-RULES §2)", () => {
  it("builds the same mailto request the public deletion page links to", () => {
    assert.ok(
      publicPage.includes(`href="${accountDeletionMailto()}"`),
      "the public page must link the exact mailto the app uses",
    );
  });

  it("encodes the subject so it matches the public page's subject", () => {
    assert.equal(
      accountDeletionMailto(),
      `mailto:${ACCOUNT_DELETION_EMAIL}?subject=Delete%20my%20Cumulus%20ID%20account`,
    );
    assert.ok(publicPage.includes(encodeURIComponent(ACCOUNT_DELETION_SUBJECT)));
  });

  it("keeps the deletion page path the landing site serves", () => {
    assert.equal(ACCOUNT_DELETION_PAGE_PATH, "/account/delete");
    assert.ok(publicPage.includes('rel="canonical" href="https://cumuluscloud.app/account/delete"'));
  });

  it("confirms before anything is deleted", () => {
    assert.match(ACCOUNT_DELETION_CONFIRMATION.body, /before anything is deleted/);
    assert.ok(ACCOUNT_DELETION_CONFIRMATION.confirmLabel.length > 0);
    assert.ok(ACCOUNT_DELETION_CONFIRMATION.cancelLabel.length > 0);
  });

  it("never asks for a password, PIN or verification code", () => {
    assert.match(ACCOUNT_DELETION_CONFIRMATION.body, /Do not send passwords, PINs or verification codes/);
    const copy = Object.values(ACCOUNT_DELETION_CONFIRMATION).join(" ");
    assert.doesNotMatch(copy, /enter your password|enter your pin|enter the code/i);
  });

  it("offers no Cognito or Amplify sign-in in its copy", () => {
    const copy = `${accountDeletionMailto()} ${Object.values(ACCOUNT_DELETION_CONFIRMATION).join(" ")}`;
    assert.doesNotMatch(copy, /cognito|amplify/i);
  });
});
