import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  createEnvelope,
  parseMasterKey,
  sha256,
  signShare,
  verifyShare,
} from "../src/crypto.mjs";
import { HttpError } from "../src/errors.mjs";

const KEY = Buffer.alloc(32, 7);
const AAD = Buffer.from("drive/object/42");

test("sha256 matches the published SHA-256 of 'abc'", () => {
  assert.equal(
    sha256("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("parseMasterKey accepts 64 hex digits, 32 bytes of base64, and trims whitespace", () => {
  const hex = "00".repeat(31) + "ff";
  assert.deepEqual(parseMasterKey(hex), Buffer.from(hex, "hex"));
  assert.deepEqual(parseMasterKey("  " + hex + "\n"), Buffer.from(hex, "hex"));
  const raw = randomBytes(32);
  assert.deepEqual(parseMasterKey(raw.toString("base64")), raw);
});

test("parseMasterKey refuses a missing key and any length other than 32 bytes", () => {
  assert.throws(() => parseMasterKey(undefined), /CUMULUS_KMS_MASTER_KEY is required/);
  assert.throws(() => parseMasterKey("   "), /CUMULUS_KMS_MASTER_KEY is required/);
  assert.throws(() => parseMasterKey(randomBytes(16).toString("base64")), /must decode to 32 bytes/);
  assert.throws(() => parseMasterKey("ab".repeat(33)), /must decode to 32 bytes/);
});

test("createEnvelope refuses a master key that is not 32 bytes", () => {
  assert.throws(() => createEnvelope(Buffer.alloc(16)), /must be 32 bytes/);
  assert.throws(() => createEnvelope("not a buffer"), /must be 32 bytes/);
});

test("seal and open round trip, and the envelope carries no plaintext key", () => {
  const env = createEnvelope(KEY);
  const plaintext = Buffer.from("quarterly dataset, 1,024 rows");
  const { ciphertext, envelope } = env.seal(plaintext, AAD);

  assert.equal(envelope.v, 1);
  assert.equal(envelope.alg, "AES-256-GCM");
  assert.ok(envelope.wrappedDek.startsWith("v1:"));
  assert.equal(Buffer.from(envelope.nonce, "base64").length, 12);
  assert.equal(Buffer.from(envelope.tag, "base64").length, 16);
  assert.notDeepEqual(ciphertext, plaintext);
  assert.equal(ciphertext.length, plaintext.length);
  assert.ok(!JSON.stringify(envelope).includes(plaintext.toString("base64")));

  assert.deepEqual(env.open(ciphertext, envelope, AAD), plaintext);
});

test("each seal uses a fresh data key and nonce", () => {
  const env = createEnvelope(KEY);
  const a = env.seal(Buffer.from("same bytes"), AAD);
  const b = env.seal(Buffer.from("same bytes"), AAD);
  assert.notEqual(a.envelope.wrappedDek, b.envelope.wrappedDek);
  assert.notEqual(a.envelope.nonce, b.envelope.nonce);
  assert.notDeepEqual(a.ciphertext, b.ciphertext);
});

test("open refuses a ciphertext whose bytes were altered", () => {
  const env = createEnvelope(KEY);
  const { ciphertext, envelope } = env.seal(Buffer.from("hello drive"), AAD);
  const tampered = Buffer.from(ciphertext);
  tampered[0] ^= 0x01;
  assert.throws(
    () => env.open(tampered, envelope, AAD),
    (err) => err instanceof HttpError && err.code === "DecryptFailed" && err.status === 500,
  );
});

test("open refuses a different associated data (object swapped between keys)", () => {
  const env = createEnvelope(KEY);
  const { ciphertext, envelope } = env.seal(Buffer.from("hello drive"), AAD);
  assert.throws(
    () => env.open(ciphertext, envelope, Buffer.from("drive/object/43")),
    (err) => err instanceof HttpError && err.code === "DecryptFailed",
  );
});

test("open refuses an envelope it does not recognise", () => {
  const env = createEnvelope(KEY);
  const { ciphertext, envelope } = env.seal(Buffer.from("x"), AAD);
  assert.throws(
    () => env.open(ciphertext, null, AAD),
    (err) => err instanceof HttpError && err.code === "InvalidEnvelope",
  );
  assert.throws(
    () => env.open(ciphertext, { ...envelope, v: 2 }, AAD),
    (err) => err instanceof HttpError && err.code === "InvalidEnvelope",
  );
  assert.throws(
    () => env.open(ciphertext, { ...envelope, alg: "AES-128-GCM" }, AAD),
    (err) => err instanceof HttpError && err.code === "InvalidEnvelope",
  );
});

test("open with the wrong master key does not return plaintext", () => {
  const sealed = createEnvelope(KEY).seal(Buffer.from("secret"), AAD);
  const other = createEnvelope(Buffer.alloc(32, 9));
  // The wrapped data key fails its own GCM check before the object is touched,
  // and that failure is reported as the same DecryptFailed a tampered object gets.
  assert.throws(
    () => other.open(sealed.ciphertext, sealed.envelope, AAD),
    (err) => err instanceof HttpError && err.code === "DecryptFailed" && err.status === 500,
  );
});

test("open refuses a tampered wrapped data key with DecryptFailed", () => {
  const env = createEnvelope(KEY);
  const { ciphertext, envelope } = env.seal(Buffer.from("x"), AAD);
  const packed = Buffer.from(envelope.wrappedDek.slice(3), "base64");
  packed[packed.length - 1] ^= 0x01;
  const tampered = { ...envelope, wrappedDek: `v1:${packed.toString("base64")}` };
  assert.throws(
    () => env.open(ciphertext, tampered, AAD),
    (err) => err instanceof HttpError && err.code === "DecryptFailed",
  );
});

test("signShare and verifyShare accept a matching signature and reject any change", () => {
  const secret = "share-secret";
  const sig = signShare(secret, "share_1", 1_900_000_000);
  assert.equal(sig.length, 64);
  assert.equal(verifyShare(secret, "share_1", 1_900_000_000, sig), true);
  assert.equal(verifyShare(secret, "share_2", 1_900_000_000, sig), false);
  assert.equal(verifyShare(secret, "share_1", 1_900_000_001, sig), false);
  assert.equal(verifyShare("other-secret", "share_1", 1_900_000_000, sig), false);
  assert.equal(verifyShare(secret, "share_1", 1_900_000_000, sig.slice(0, 10)), false);
  assert.equal(verifyShare(secret, "share_1", 1_900_000_000, undefined), false);
});
