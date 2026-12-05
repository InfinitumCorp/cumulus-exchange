/**
 * inf512-v1: 512-bit key material for Infinitum products.
 * AES-256-XTS (512-bit key) for file-like storage, always paired with HMAC-SHA-512.
 * AES-256-GCM for records. SHA-512 / HKDF-SHA-512 / HMAC-SHA-512 for derivation and integrity.
 * There is no "AES-512". Vetted primitives only (node:crypto).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const FORMAT = "inf512-v1";
export const MAGIC = Buffer.from("INF5");
export const VERSION = 1;
export const KDF_HKDF_SHA512 = 1;
export const ALG_GCM = 1;
export const ALG_XTS_HMAC = 2;
export const MASTER_BYTES = 64;
export const SECTOR = 4096;

export class Inf512Error extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** 64 random bytes (512 bits). */
export function generateMasterKey() {
  return randomBytes(MASTER_BYTES);
}

/** Parse a 512-bit master key from 128 hex chars or base64. Anything else is refused. */
export function parseMasterKey512(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Inf512Error("master_missing", "A 512-bit master key is required (64 bytes, base64 or hex)");
  }
  const text = value.trim();
  const buf = /^[0-9a-fA-F]{128}$/.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (buf.length !== MASTER_BYTES) {
    throw new Inf512Error("master_length", "Master key must decode to 64 bytes (512 bits)");
  }
  return buf;
}

export function sha512(bytes) {
  return createHash("sha512").update(bytes).digest("hex");
}

export function hmac512(key, ...parts) {
  const h = createHmac("sha512", key);
  for (const part of parts) h.update(part);
  return h.digest();
}

export function ctEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** HKDF-SHA-512 subkey. info = "inf512-v1|<product>|<purpose>|<id>". */
export function context(product, purpose, id = "") {
  return `${FORMAT}|${product}|${purpose}|${id}`;
}

export function deriveKey(master, salt, info, length) {
  if (!Buffer.isBuffer(master) || master.length !== MASTER_BYTES) {
    throw new Inf512Error("master_length", "Master key must be 64 bytes");
  }
  return Buffer.from(hkdfSync("sha512", master, salt, Buffer.from(info), length));
}

function head(alg) {
  return Buffer.concat([MAGIC, Buffer.from([VERSION, KDF_HKDF_SHA512, alg, 0])]);
}

function checkHead(buf, alg) {
  if (buf.length < 8 || !buf.subarray(0, 4).equals(MAGIC)) throw new Inf512Error("not_inf5", "Not an INF5 envelope");
  if (buf[4] !== VERSION || buf[5] !== KDF_HKDF_SHA512 || buf[6] !== alg || buf[7] !== 0) {
    throw new Inf512Error("unsupported", "Unsupported INF5 version or algorithm");
  }
}

export function isInf5(bytes) {
  return bytes.length >= 4 && Buffer.from(bytes.subarray(0, 4)).equals(MAGIC);
}

/**
 * Records, messages, tokens, wrapped keys: AES-256-GCM, fresh salt and 96-bit nonce.
 * Layout: INF5 | ver | kdf | alg | flags | salt(16) | nonce(12) | ciphertext | tag(16).
 * The header and the "inf512-v1|product|purpose|id" context are bound as AAD.
 */
export function sealRecord(master, ctx, plaintext) {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const header = head(ALG_GCM);
  const key = deriveKey(master, salt, ctx, 32);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.concat([header, Buffer.from(ctx)]));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([header, salt, nonce, body, cipher.getAuthTag()]);
  } finally {
    key.fill(0);
  }
}

export function openRecord(master, ctx, sealed) {
  const buf = Buffer.from(sealed);
  checkHead(buf, ALG_GCM);
  if (buf.length < 8 + 16 + 12 + 16) throw new Inf512Error("truncated", "Envelope is truncated");
  const header = buf.subarray(0, 8);
  const salt = buf.subarray(8, 24);
  const nonce = buf.subarray(24, 36);
  const tag = buf.subarray(buf.length - 16);
  const body = buf.subarray(36, buf.length - 16);
  const key = deriveKey(master, salt, ctx, 32);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.concat([header, Buffer.from(ctx)]));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Inf512Error("auth_failed", "Authentication failed");
  } finally {
    key.fill(0);
  }
}

function assertXtsKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 64) throw new Inf512Error("xts_key", "XTS key must be 64 bytes");
  if (key.subarray(0, 32).equals(key.subarray(32))) {
    throw new Inf512Error("xts_equal_halves", "XTS key halves must differ");
  }
}

/** Raw AES-256-XTS over one data unit (length multiple of 16, at least 16). No authentication. */
export function xtsCrypt(key, tweak, data, decrypt = false) {
  assertXtsKey(key);
  if (tweak.length !== 16) throw new Inf512Error("xts_tweak", "Tweak must be 16 bytes");
  if (data.length < 16) throw new Inf512Error("xts_short", "XTS needs at least 16 bytes");
  const make = decrypt ? createDecipheriv : createCipheriv;
  const c = make("aes-256-xts", key, tweak);
  return Buffer.concat([c.update(data), c.final()]);
}

function sectorTweak(fileNonce, index) {
  const t = Buffer.alloc(16);
  fileNonce.copy(t, 0);
  t.writeBigUInt64LE(BigInt(index), 8);
  return t;
}

function xtsSectors(key, fileNonce, data, decrypt) {
  const out = [];
  for (let i = 0, off = 0; off < data.length; i += 1, off += SECTOR) {
    out.push(xtsCrypt(key, sectorTweak(fileNonce, i), data.subarray(off, off + SECTOR), decrypt));
  }
  return Buffer.concat(out);
}

/**
 * Files, local databases, caches, backups: AES-256-XTS (512-bit key), 4096-byte sectors,
 * then HMAC-SHA-512 over header + ciphertext (XTS alone has no authentication).
 * Layout: INF5 | ver | kdf | alg | flags | salt(16) | fileNonce(8) | plainLen(8, BE) | ciphertext | hmac(64).
 */
export function sealFile(master, ctx, plaintext) {
  const salt = randomBytes(16);
  const fileNonce = randomBytes(8);
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(plaintext.length));
  const header = Buffer.concat([head(ALG_XTS_HMAC), salt, fileNonce, len]);
  const keys = deriveKey(master, salt, ctx, 128);
  try {
    const padded = Buffer.alloc(Math.max(16, Math.ceil(plaintext.length / 16) * 16));
    Buffer.from(plaintext).copy(padded);
    const body = xtsSectors(keys.subarray(0, 64), fileNonce, padded, false);
    const mac = hmac512(keys.subarray(64), header, Buffer.from(ctx), body);
    return Buffer.concat([header, body, mac]);
  } finally {
    keys.fill(0);
  }
}

export function openFile(master, ctx, sealed) {
  const buf = Buffer.from(sealed);
  checkHead(buf, ALG_XTS_HMAC);
  if (buf.length < 40 + 16 + 64) throw new Inf512Error("truncated", "Envelope is truncated");
  const header = buf.subarray(0, 40);
  const salt = buf.subarray(8, 24);
  const fileNonce = buf.subarray(24, 32);
  const plainLen = Number(buf.readBigUInt64BE(32));
  const body = buf.subarray(40, buf.length - 64);
  const mac = buf.subarray(buf.length - 64);
  const keys = deriveKey(master, salt, ctx, 128);
  try {
    // Verify before any decryption.
    if (!ctEqual(mac, hmac512(keys.subarray(64), header, Buffer.from(ctx), body))) {
      throw new Inf512Error("auth_failed", "Authentication failed");
    }
    if (body.length % 16 !== 0 || plainLen > body.length) throw new Inf512Error("auth_failed", "Authentication failed");
    return xtsSectors(keys.subarray(0, 64), fileNonce, body, true).subarray(0, plainLen);
  } finally {
    keys.fill(0);
  }
}
