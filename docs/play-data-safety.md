# Google Play data safety: Cumulus://Cloud (Cumulus Exchange console)

This file is the working source for the Play Console Data safety form. It describes what the code in this repository does today. It must be updated in the same change as any code that collects, stores, shares or deletes data. A test (`scripts/play-data-safety.test.mjs`) checks the points that can be checked mechanically.

Status: draft for William's review. Items marked **CONFIRM** were not verifiable from this repository alone and must be checked before the form is submitted.

## Scope of this build

- Web console (TanStack Start app) with a cloud API (`cloud/`). No native Android or iOS project lives in this repository. If an Android build is added, this form and the app's manifest must be updated together.
- No advertising SDK is present (no AdMob, AdSense, GPT or UMP code). Advertising ID and the ad-related Data safety answers are therefore "No". If an ads SDK is added, this file and the consent flow in `STORE-LAUNCH-RULES.md` section 3 apply first.

## Sign-in and account data

Sign-in is Cumulus ID only (OIDC issuer `id.cumuluscloud.app`, PKCE). The app holds no passwords or PINs.

| Data type | Collected | Shared | Required | Purpose | Source in code |
| --- | --- | --- | --- | --- | --- |
| Name | Yes | No | Yes, to sign in | Account management, show the signed-in person | `src/lib/auth/cumulus-id.ts` (`claims.name`), `src/lib/auth/use-current-user.ts` |
| Email address | Yes | No | Yes, to sign in | Account management | `src/lib/auth/cumulus-id.ts` (`claims.email`), `src/lib/auth/verify.server.ts` |
| User IDs (Cumulus ID subject, `cid_...`) | Yes | No | Yes | Account management, app functionality, ownership of Drive and Exchange records | `cloud/src/auth.mjs` (`verifyCid`, `liveSubject`), `drive_identity` table in `migrations/0005_drive_identity_cid.sql` |
| Device or other IDs (IP address stored on each sign-in session) | Yes | No | Yes, to sign in | Account management, session security | `src/lib/auth/server.ts` (Better Auth, no `disableIpTracking`), `session.ipAddress` in `migrations/0001_auth.sql` |

Google and Apple sign-in are offered inside the hosted Cumulus ID sign-in page. This app does not add its own Google or Apple SDK, so no separate Google or Apple data flow exists here.

The running build writes the `user` and `session` tables through Better Auth. Better Auth stores the client IP address on every new session row (verified in the installed Better Auth package: the internal adapter sets `ipAddress` from the request headers when a session is created). The app does not set `advanced.ipAddress.disableIpTracking`, so the IP address is collected and is listed above. **CONFIRM with William:** the retention period for `session.ipAddress`. Turning tracking off is not a drop-in change: the same flag also makes Better Auth's IP-based rate limiting return no bucket, which weakens sign-in protection. Keep the IP and state its retention, or change that trade-off deliberately in `src/lib/auth/server.ts`.

## Analytics (Amplitude)

- SDK: `@amplitude/analytics-browser`, initialised in `src/lib/infinitum-amplitude.ts`.
- Enabled events: **page views and sessions only**. Every other autocapture option, session replay, remote config, diagnostics and IP tracking is off (`src/lib/amplitude-privacy.ts`, `PRIVACY_OPTIONS`).
- The public client key is bundled in source. It is not a secret.

| Data type | Collected | Shared | Required | Purpose |
| --- | --- | --- | --- | --- |
| App activity (page views and sessions) | Yes | Yes, with Amplitude as a service provider | No (analytics only) | Analytics |
| Device or other IDs (Amplitude device and session identifiers set by the SDK) | Yes | Yes, with Amplitude | No | Analytics |
| Approximate location | No (`ipAddress: false`, `serverZone: "US"`) | - | - | - |

**CONFIRM:** whether Amplitude's own server applies any IP-derived location to these events. The SDK is configured not to track IP addresses, but the Play form asks about what the app collects and shares, so record the answer from the Amplitude project settings.

## Cumulus Drive (files and folders)

- Bytes are sealed on the server with AES-256-GCM envelope encryption (`cloud/src/crypto.mjs`, `cloud/src/drive.mjs`). File and folder names are also sealed on the client (`src/lib/drive/seal.ts`, `sealName`).
- Storage is per tenant: filesystem driver by default, S3-compatible driver as an option (`cloud/src/storage.mjs`).
- Metadata includes an owner ID, display name, sizes, share grants and an audit log of actions (`migrations/0002_cumulus_drive.sql`, `migrations/0003_drive_parity.sql`).

| Data type | Collected | Shared | Required | Purpose |
| --- | --- | --- | --- | --- |
| Files and documents (user content) | Yes, only when the person uploads it | Only when the owner shares it, under the owner's share grant | No | App functionality |
| Other user-generated content (folder and file names, share settings) | Yes | Only when shared | No | App functionality |

Deletion: deleting a file removes its metadata record and calls `storage.delete` for its blob. The S3-compatible driver sends a `DeleteObject` for the same key that was written (`cloud/src/storage.mjs`, covered by `cloud/test/storage-s3.test.mjs` against a loopback stub; not yet run against a live bucket). **CONFIRM:** two gaps before the Play "delete data" answer is given:
- A failed storage delete does not fail the API call. `discardBlob` in `cloud/src/drive.mjs` logs it at error level (`blob delete failed; bytes may be orphaned`, with the tenant and blob ID, never the object key; `cloud/test/drive-blob-delete.test.mjs`). The person is still told the delete succeeded, and the orphaned bytes stay until an operator removes them. **CONFIRM:** whether an operator log is enough for the "delete data" answer, or whether orphaned blobs need a retry or sweep.
- Earlier versions of a file keep their blob IDs in the `versions` table. Deleting the file also deletes those version rows, their blobs and their quota, in the same `deleteObject` call (`cloud/src/drive.mjs`, covered by the version case in `cloud/test/drive-blob-delete.test.mjs`). The same failed-delete log line above applies to each version blob.

## Cumulus Exchange (dataset licensing)

- Licensing is opt-in. Nothing from a person's Drive is listed or licensed unless they opt in. The consent rules are in `src/lib/exchange/lifecycle.ts`. Revoking consent burns the CDAT licence.
- A sale mints one soulbound CDAT licence per buyer. The licence is read-only.
- Store records include listings, offers, licence tokens, sale amounts in cents and revenue split (85% to the owner, `REV_SHARE` in `src/lib/exchange/model.ts`).

| Data type | Collected | Shared | Required | Purpose |
| --- | --- | --- | --- | --- |
| Financial info (sale amounts and revenue split for datasets) | Yes, only for listed datasets | Yes, with the licensee for that licence | No | App functionality |
| Other app activity (listings, offers, licence status) | Yes, only for listed datasets | Yes, with the licensee for that licence | No | App functionality |

The dataset content licensed to a buyer is aggregated (`privacyLevel: "aggregated"` in the seed data). Raw rows stay in the owner's tenant until a licence is accepted.

## Payments

- Storage plans are paid on the Cumulus billing hub (`mail.cumuluscloud.app/api/billing`), which opens Stripe Checkout. This app holds no Stripe key and makes no payment calls (`src/components/exchange/storage-plans.tsx`).
- **CONFIRM with William:** plans for Cumulus Drive storage are bought with an external web checkout. Google Play's payment policy for digital goods applies to Android apps. If an Android build sells storage in-app or links out from it, that needs a policy decision before submission.

## Data not collected by this build

- Precise or approximate location (geo routing is off unless explicitly enabled on the server, and it reads bundled datasets; it does not read the person's location).
- Contacts, calendar, photos from the device, health, messages, advertising ID.
- Crash or diagnostic data: Amplitude diagnostics are off (`enableDiagnostics: false`).

## Security

- **Encrypted in transit:** all app and API traffic is served over HTTPS. **CONFIRM:** the production host and the Cumulus ID issuer enforce HTTPS only.
- **Encrypted at rest:** Drive blob bytes (AES-256-GCM envelope, see above). **CONFIRM:** the encryption of database columns and backups at the hosting provider.

## Deletion

- In-app Delete account: not yet in the UI. It is a layout placement decision (see `PROGRESS.md`).
- Web deletion request: `landing/public/account/delete/index.html` is the public page at `/account/delete`. It asks people to email `info@theinfinitumcorporation.com`, and states what is deleted.
- The Play form's "delete data" answer is **Yes, by request**, with the web URL above as the deletion page. Keep it in sync with the in-app flow once that exists.

## HRVST

HRVST is a seeded sample listing (`ds_hrvst`) in `src/lib/exchange/seed.ts`. It is not collection from users in this build. William's decision on the always-on consent gate (store rules section 5) is still open. If that decision changes the collection, this file must change in the same commit.
