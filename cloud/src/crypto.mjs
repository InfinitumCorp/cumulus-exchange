import { createDecipheriv, createHash, createHmac } from "node:crypto";
import { HttpError } from "./errors.mjs";
import { context, ctEqual, hmac512, openRecord, parseMasterKey512, sealRecord, sha512 } from "./inf512.mjs";

/** Legacy SHA-256 digests (64 hex) stay verifiable; new digests are SHA-512 (128 hex). */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function digest(bytes) {
  return sha512(bytes);
}

export function digestMatches(bytes, stored) {
  const expected = String(stored).length === 64 ? sha256(bytes) : sha512(bytes);
  return ctEqual(expected, String(stored));
}

/** CUMULUS_KMS_MASTER_KEY is a 512-bit key: 64 bytes, base64 or hex. */
export function parseMasterKey(value) {
  return parseMasterKey512(value);
}

/** Optional 32-byte pre-inf512 key. It only opens old v1 envelopes so they can be migrated. */
export function parseLegacyKey(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(trimmed) ? Buffer.from(trimmed, "hex") : Buffer.from(trimmed, "base64");
  if (buf.length !== 32) throw new Error("CUMULUS_KMS_LEGACY_KEY must decode to 32 bytes");
  return buf;
}

function unwrapDek(master, packed) {
  if (typeof packed !== "string" || !packed.startsWith("v1:")) {
    throw new HttpError(500, "InvalidEnvelope", "Unsupported wrapped key");
  }
  const raw = Buffer.from(packed.slice(3), "base64");
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const body = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", master, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/**
 * Envelope encryption, inf512-v1. Each object is an INF5 record: a fresh HKDF-SHA-512 subkey
 * from the 512-bit master, AES-256-GCM, AAD bound to product/purpose/tenant/blob.
 * Rows with {v:1} (old random-DEK AES-GCM format) still open with the legacy key and
 * are re-sealed by migrate().
 */
export function createEnvelope(masterKey, legacyKey = null) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 64) {
    throw new Error("Envelope master key must be 64 bytes (512 bits)");
  }
  const ctx = (aad) => context("cumulus-drive", "object", aad);
  return {
    seal(plaintext, aad) {
      return {
        ciphertext: sealRecord(masterKey, ctx(aad), plaintext),
        envelope: { v: 2, fmt: "inf512-v1", alg: "AES-256-GCM", kdf: "HKDF-SHA-512" },
      };
    },
    open(ciphertext, envelope, aad) {
      if (envelope && envelope.v === 2 && envelope.fmt === "inf512-v1") {
        try {
          return openRecord(masterKey, ctx(aad), ciphertext);
        } catch {
          throw new HttpError(500, "DecryptFailed", "Object could not be decrypted");
        }
      }
      if (envelope && envelope.v === 1 && envelope.alg === "AES-256-GCM" && legacyKey) {
        return openLegacy(legacyKey, ciphertext, envelope, aad);
      }
      throw new HttpError(500, "InvalidEnvelope", "Unsupported object envelope");
    },
    isLegacy(envelope) {
      return !envelope || envelope.v !== 2;
    },
  };
}

function openLegacy(master, ciphertext, envelope, aad) {
  const dek = unwrapDek(master, envelope.wrappedDek);
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(envelope.nonce, "base64"));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new HttpError(500, "DecryptFailed", "Object could not be decrypted");
  } finally {
    dek.fill(0);
  }
}

/** Share links: HMAC-SHA-512 (128 hex). Old HMAC-SHA-256 links (64 hex) still verify until they expire. */
export function signShare(secret, shareId, exp) {
  return hmac512(secret, Buffer.from(`${shareId}.${exp}`)).toString("hex");
}

export function verifyShare(secret, shareId, exp, signature) {
  const sig = String(signature);
  const expected =
    sig.length === 64
      ? createHmac("sha256", secret).update(`${shareId}.${exp}`).digest("hex")
      : signShare(secret, shareId, exp);
  return ctEqual(expected, sig);
}
