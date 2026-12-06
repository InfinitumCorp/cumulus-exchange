# Security: inf512-v1 encryption in cumulus-exchange

**There is no "AES-512".** inf512-v1 means *512-bit key material*: a 64-byte
(512-bit) master key, AES-256-GCM record envelopes, and SHA-512-based
HKDF/HMAC. The frozen envelope format is `INF5|version|alg|kdf|flags|salt(32)|nonce(12)|ct|tag(16)`
with alg 1 = AES-256-GCM; the reference implementation is vendored unmodified at
`third_party/inf512-v1/` (upstream commit recorded in `third_party/UPSTREAM.md`)
and the vectors in `third_party/inf512-v1/vectors/inf512-v1.json` are the contract.

## What is covered

**Drive object bytes on local disk.** Every blob written through the Drive
service — single-shot uploads (`uploadObject`), multipart part writes, editor
versions — lands sealed as an INF5 AES-256-GCM envelope, keyed per object:

- Module: `src/lib/drive/inf512.ts` (`sealingBlobStore` wraps the local
  filesystem `BlobStore`; both call sites — `src/lib/drive/service.ts`,
  `src/lib/drive/parity.ts` — construct stores through it).
- Per-record subkey: HKDF-SHA-512(master, salt=32 random bytes,
  info=`inf512-v1|cumulus-exchange|drive-object|<object_key>`, 32 bytes).
  The object key is bound into the info string, so envelopes are not
  interchangeable between objects.
- Fresh random 96-bit GCM nonce and a fresh 32-byte salt per write, giving
  each envelope its own subkey.
- What the server previously stored as plaintext files under `CUMULUS_BLOB_ROOT`
  (mode 0600, symlink-jailed) is now ciphertext at rest with authentication:
  any single flipped byte fails to open.

## Master key handling

- Read once per operation from env/config: **`INF512_MASTER_KEY`**, exactly
  64 bytes given as 128 hex chars or base64/base64url.
- Generate a deployment key with `randomInf512Master()` from
  `src/lib/drive/inf512.ts` (64 random bytes). Store it like any other server
  secret (host environment / secrets manager). **Never commit one** — there is
  deliberately no checked-in example value.
- No key configured → writes fall back to plaintext with **one logged
  warning** (`[inf512] INF512_MASTER_KEY is not set …`), matching this repo's
  convention that missing optional config degrades gracefully instead of
  blocking startup. A *malformed* configured key throws immediately, because
  silently writing plaintext while believing it is sealed would be worse.
- **Rotation:** reads open only under the key that sealed them. To rotate,
  re-write objects (any delete+re-upload through the Drive API re-seals under
  the current key); old-key envelopes fail closed with `authentication failed`
  rather than opening as garbage. Key rotation for existing data without a
  rewrite pass is not automated yet (see Not covered).
- Data sealed before an un-set/lost key cannot be recovered by the server;
  that is inherent to at-rest encryption.

## Migration of pre-existing plaintext

Legacy plaintext blobs migrate transparently on read: `sealingBlobStore.get`
returns bytes verbatim when they do not carry a valid INF5 header, and seals
on the next write (Drive versioning re-writes through `store.put`, which
always seals when a master key is set). Objects already carrying an INF5
header are always opened; a tampered envelope is a hard error even if it
would coincidentally look like plaintext elsewhere. This follows the library's
`migrateToGcm` semantics without its write-back step.

## Client-side passphrase sealing composes

The optional zero-knowledge layer in `src/lib/drive/seal.ts` (browser PBKDF2 +
AES-GCM `CMLS` format, key never sent to the server) is unchanged and
independent. A client-sealed payload uploaded to the server is opaque plaintext
to the server's inf512 layer, which then encrypts it again at rest. The two
layers protect against different adversaries (server operator vs network/user).

## Test coverage

`src/lib/drive/inf512.test.ts` (run via `npm run test:drive`):

- Known-answer vectors from the shared `vectors/inf512-v1.json`: SHA-512,
  HMAC-SHA-512, HKDF-SHA-512, GCM envelope bytes, XTS raw + XTS+HMAC envelope
  bytes (library-level KAT; this repo consumes the XTS primitives via the same
  vendored code and reproduces the frozen vectors).
- Tamper: one flipped bit in tag or ciphertext body must fail authentication.
- Wrong master key, wrong info string must fail.
- Cross-implementation parity: node.ts vs web.ts produce byte-identical GCM
  envelopes and each opens the other's output.
- Round-trip through the real sealing store: what lands on disk starts with
  the INF5 magic and no longer contains the plaintext sentinel; reads return
  the original bytes.
- Migration: pre-existing plaintext written beneath the wrapper reads back
  correctly and is sealed on rewrite.
- Fallback: with no master key configured, disk bytes stay plaintext.
- Key change: a sealed object fails closed under a different key.

## Deliberately not covered

- **Transport:** TLS termination, gate/JWT verification, cookie signing — all
  pre-existing mechanisms, untouched.
- **Searchable fields:** file display names and folder names in PGLite remain
  queryable plaintext unless a user opts into client-side `cmls1.` name
  sealing (which predates this work). Search needs plaintext today.
- **PGLite database files** under `CUMULUS_PGLITE_DIR` (metadata rows: names,
  hashes of ciphertext-free digests, quota counters, audit trail, Better Auth
  session/OAuth-token tables). Only the object byte store wraps writes behind
  a seam small enough to seal confidently; DB-file-level encryption (XTS over
  the volume, per the work definition) belongs to the platform volume layer.
- **cloud/ hosted Drive** (`cloud/src/*`) already runs its own AES-256-GCM
  envelope scheme keyed by `CUMULUS_KMS_MASTER_KEY` with wrapped DEKs stored
  in Postgres; it was left as-is rather than rewritten mid-flight onto the
  frozen INF5 envelope. Unifying them is future work.
- **Key lifecycle automation:** no automatic rotation/re-wrap job exists; the
  master key arrives whole from the environment and lives in process memory.
- **XTS in-process use:** this app persists files through Node only, so they
  go out as authenticated GCM records; XTS+HMAC applies where sector-granular
  volume/local-DB encryption exists. XTS is never faked in browser contexts.
- Third-party internals (Better Auth internals, OAuth provider token storage
  beyond what Better Auth already encrypts under `BETTER_AUTH_SECRET`).

Not FIPS validated. Nothing here should be described as "AES-512".
