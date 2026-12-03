// STORE-LAUNCH-RULES §2: Google Play needs a public web URL for account-deletion requests.
// The landing site serves /account/delete from landing/public/account/delete/index.html.
// These checks pin the contract: the page exists, names a deletion request route by email,
// loads no scripts (so it adds no analytics or tracking), and offers no Cognito sign-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = readFileSync(join(root, "landing/public/account/delete/index.html"), "utf8");

test("deletion page has a title and a single h1 heading", () => {
  assert.match(page, /<title>Delete your account[^<]*<\/title>/);
  assert.equal((page.match(/<h1[\s>]/g) ?? []).length, 1);
});

test("deletion page gives a mailto request route with a deletion subject", () => {
  assert.match(
    page,
    /href="mailto:info@theinfinitumcorporation\.com\?subject=Delete%20my%20Cumulus%20ID%20account"/,
  );
});

test("deletion page loads no scripts, so it adds no analytics or tracking", () => {
  assert.doesNotMatch(page, /<script[\s>]/i);
  assert.doesNotMatch(page, /amplitude/i);
});

test("deletion page tells people never to send passwords or codes", () => {
  assert.match(page, /Do not send passwords, PINs or verification codes/);
});

test("deletion page offers no Cognito sign-in", () => {
  assert.doesNotMatch(page, /cognito|amplify/i);
});
