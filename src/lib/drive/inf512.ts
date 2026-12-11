/**
 * inf512-v1 for Cumulus Cloud (Drive): 512-bit key material at rest.
 * There is no "AES-512": this means a 64-byte master key, AES-256-GCM record
 * envelopes (`INF5` layout, frozen), HKDF-SHA-512 subkeys per record.
 *
 * The primitives live in the vendored reference implementation
 * (`third_party/inf512-v1/src/`) and are never re-implemented here. This
 * module only:
 *   - resolves the 64-byte master from INF512_MASTER_KEY (env/config);
 *   - binds the object key into the info string of every envelope;
 *   - wraps the local BlobStore so bytes hit the disk sealed;
 *   - migrates pre-existing plaintext on read (writes always seal).
 *
 * Master key material:
 *   INF512_MASTER_KEY — 64 random bytes, hex or base64. One per deployment.
 *   Generate with randomInf512Master(); NEVER commit one. When unset the
 *   store falls back to plaintext with a single logged warning, so behaviour
 *   does not change for deployments that have not opted in yet.
 *
 * Client-side passphrase sealing (CMLS, `src/lib/drive/seal.ts`) is a
 * separate zero-knowledge layer handled in the browser and deliberately left
 * untouched: server-side sealing here composes with it (already-sealed
 * payloads are just opaque plaintext to this layer).
 */
import { openGcm, sealGcm } from "../../../third_party/inf512-v1/src/node.ts";
import { Inf5Error, MAGIC, MASTER_LEN, infoString, parseHeader } from "../../../third_party/inf512-v1/src/format.ts";
import type { BlobStore } from "@/lib/drive/blob-store";

export { Inf5Error };

/** The product name bound into every info string. */
export const PRODUCT = "cumulus-exchange";

let warnedNoMaster = false;

/** Decode INF512_MASTER_KEY: 64 bytes given as 128 hex chars, or base64(base64url). */
export function decodeMaster(raw: string): Uint8Array {
  const value = raw.trim();
  if (/^[a-f0-9]+$/i.test(value)) {
    if (value.length === MASTER_LEN * 2) {
      const decoded = Buffer.from(value.toLowerCase(), "hex");
      if (decoded.length === MASTER_LEN) return new Uint8Array(decoded);
    }
    throw new Error("INF512_MASTER_KEY hex form must be exactly 128 hex characters (64 bytes)");
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64");
  } catch {
    throw new Error("INF512_MASTER_KEY must be 64 bytes as hex or base64");
  }
  if (decoded.length !== MASTER_LEN || !value.trim()) {
    throw new Error("INF512_MASTER_KEY must be 64 bytes as hex or base64");
  }
  return new Uint8Array(decoded);
}

/**
 * The 64-byte inf512 master for this deployment, or null when unconfigured.
 * A malformed configured key throws immediately: silence here would mean
 * silently writing plaintext forever while believing it is sealed.
 */
export function inf512MasterFromEnv(env: Record<string, string | undefined> = process.env): Uint8Array | null {
  const raw = env.INF512_MASTER_KEY?.trim();
  if (!raw) return null;
  return decodeMaster(raw);
}

/** Generate fresh 64-byte master material for provisioning (never logged). */
export { randomMaster as randomInf512Master } from "../../../third_party/inf512-v1/src/node.ts";

function masterForWrites(): Uint8Array | null {
  const master = inf512MasterFromEnv();
  if (!master && !warnedNoMaster) {
    warnedNoMaster = true;
    console.warn(
      "[inf512] INF512_MASTER_KEY is not set; Drive objects will be stored as PLAINTEXT at rest.",
    );
  }
  return master;
}

/** True when the bytes carry a parseable INF5 header (already an envelope). */
export function hasInf5Header(bytes: Uint8Array): boolean {
  try {
    parseHeader(bytes);
    return true;
  } catch {
    return false;
  }
}

/** info = "inf512-v1|cumulus-exchange|<purpose>|<id>" — id binding lives in the info string. */
export function storageInfo(purpose: string, id: string): string {
  for (const part of [purpose, id]) {
    if (part.includes("|")) throw new Error(`info components must not contain '|': ${part}`);
  }
  return infoString(PRODUCT, purpose, id);
}

/**
 * Seal bytes for at-rest storage under the object key. GCM per the work
 * definition (records/files in browser-or-worker contexts; this repo runs
 * server-side Node but XTS is reserved for volumes/local DBs and is NOT
 * faked here — files go out as authenticated GCM records keyed by their
 * object key, mirroring the cloud/ hosted-drive envelope scheme).
 */
export function sealAtRest(master: Uint8Array, purpose: string, id: string, plaintext: Uint8Array): Uint8Array {
  return sealGcm(master, storageInfo(purpose, id), plaintext);
}

/**
 * Open an INF5 envelope produced by {@link sealAtRest}. Tampered bytes, a
 * wrong key, or a wrong id/purpose all fail authentication.
 */
export function openAtRest(master: Uint8Array, purpose: string, id: string, envelope: Uint8Array): Uint8Array {
  return openGcm(master, storageInfo(purpose, id), envelope);
}

/**
 * Wrap a BlobStore so every byte written to the backing provider is sealed
 * first and opened transparently after read. Data that predates inf512-v1
 * (plaintext on disk) migrates on read: an unparseable header is returned
 * verbatim, while a valid INF5 envelope is ALWAYS opened and a tampered
 * envelope is a hard error — never silently treated as plaintext.
 */
export function sealingBlobStore(inner: BlobStore): BlobStore {
  return {
    async put(key, bytes) {
      const master = masterForWrites();
      if (!master) return inner.put(key, bytes);
      return inner.put(key, sealAtRest(master, "drive-object", key, bytes));
    },
    async get(key) {
      const raw = await inner.get(key);
      if (!hasInf5Header(raw)) return raw; // legacy plaintext, migrated on read
      const master = inf512MasterFromEnv();
      if (!master) {
        throw new Inf5Error(
          "object is inf512-sealed but INF512_MASTER_KEY is not set; restore the key to read it",
        );
      }
      return openAtRest(master, "drive-object", key, raw);
    },
    async remove(key) {
      return inner.remove(key);
    },
    async exists(key) {
      return inner.exists(key);
    },
  };
}

/**
 * The first four bytes of a sealed envelope, for tests that want to confirm
 * what landed on disk without importing the whole format module.
 */
export function looksSealedOnDisk(bytes: Uint8Array): boolean {
  return bytes.length > MAGIC.length && MAGIC.every((byte, index) => bytes[index] === byte);
}
