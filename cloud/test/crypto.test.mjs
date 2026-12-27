import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { HttpError } from "../src/errors.mjs";
import { createEnvelope, parseMasterKey, sha256, verifyShare, signShare } from "../src/crypto.mjs";

test("envelope round-trips and binds the AAD", () => {
  const env = createEnvelope(randomBytes(32));
  const { ciphertext, envelope } = env.seal(Buffer.from("hello"), "t1/a");
  assert.equal(env.open(ciphertext, envelope, "t1/a").toString(), "hello");
  assert.throws(() => env.open(ciphertext, envelope, "t1/b"), /could not be decrypted/);
});

test("a truncated object tag is refused, not checked as a short tag", () => {
  const env = createEnvelope(randomBytes(32));
  const { ciphertext, envelope } = env.seal(Buffer.from("hello"), "aad");
  const short = { ...envelope, tag: Buffer.from(envelope.tag, "base64").subarray(0, 4).toString("base64") };
  assert.throws(() => env.open(ciphertext, short, "aad"), /could not be decrypted/);
});

test("a truncated wrapped key is refused", () => {
  const env = createEnvelope(randomBytes(32));
  const { ciphertext, envelope } = env.seal(Buffer.from("hello"), "aad");
  const raw = Buffer.from(envelope.wrappedDek.slice(3), "base64");
  assert.throws(() => env.open(ciphertext, { ...envelope, wrappedDek: `v1:${raw.subarray(0, 20).toString("base64")}` }, "aad"));
});

test("share signatures verify only with the same id and expiry", () => {
  const sig = signShare("secret", "s1", 100);
  assert.equal(verifyShare("secret", "s1", 100, sig), true);
  assert.equal(verifyShare("secret", "s1", 101, sig), false);
  assert.equal(verifyShare("secret", "s1", 100, "x"), false);
});

test("a wrapped key that fails authentication surfaces as a safe HttpError, not a raw crypto error", () => {
  const sealer = createEnvelope(randomBytes(32));
  const { ciphertext, envelope } = sealer.seal(Buffer.from("hello"), "aad");
  // Wrong master key (e.g. rotated/misconfigured) and a bit-flipped wrapped key both fail GCM auth.
  const wrongMaster = createEnvelope(randomBytes(32));
  const raw = Buffer.from(envelope.wrappedDek.slice(3), "base64");
  raw[raw.length - 1] ^= 1;
  const flipped = { ...envelope, wrappedDek: `v1:${raw.toString("base64")}` };
  for (const [env, e] of [[wrongMaster, envelope], [sealer, flipped]]) {
    assert.throws(
      () => env.open(ciphertext, e, "aad"),
      (err) => err instanceof HttpError && err.status === 500 && err.code === "DecryptFailed" && !/auth/i.test(err.message),
    );
  }
});

test("parseMasterKey accepts 64-char hex or base64 of 32 bytes, trimming whitespace", () => {
  const key = randomBytes(32);
  assert.deepEqual(parseMasterKey(key.toString("hex")), key);
  assert.deepEqual(parseMasterKey(key.toString("hex").toUpperCase()), key);
  assert.deepEqual(parseMasterKey(`  ${key.toString("base64")}\n`), key);
});

test("parseMasterKey rejects missing, blank, non-string and wrong-length keys", () => {
  for (const bad of [undefined, null, 42, "", "   "]) {
    assert.throws(() => parseMasterKey(bad), /is required/);
  }
  assert.throws(() => parseMasterKey(randomBytes(16).toString("base64")), /32 bytes/);
  assert.throws(() => parseMasterKey("abcd"), /32 bytes/);
});

test("open refuses unsupported envelopes and a different master key", () => {
  const env = createEnvelope(randomBytes(32));
  const { ciphertext, envelope } = env.seal(Buffer.from("x"), "a");
  for (const bad of [null, undefined, { ...envelope, v: 2 }, { ...envelope, alg: "AES-128-GCM" }]) {
    assert.throws(() => env.open(ciphertext, bad, "a"), (e) => e instanceof HttpError && e.code === "InvalidEnvelope");
  }
  assert.throws(
    () => env.open(ciphertext, { ...envelope, wrappedDek: "v2:abc" }, "a"),
    (e) => e instanceof HttpError && e.code === "InvalidEnvelope",
  );
  const other = createEnvelope(randomBytes(32));
  assert.throws(() => other.open(ciphertext, envelope, "a"), (e) => e instanceof HttpError && e.code === "DecryptFailed");
});

test("createEnvelope rejects a master key that is not a 32-byte Buffer", () => {
  assert.throws(() => createEnvelope(randomBytes(16)), /32 bytes/);
  assert.throws(() => createEnvelope("a".repeat(32)), /32 bytes/);
});

test("sha256 is hex and verifyShare rejects wrong-length signatures", () => {
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(verifyShare("s", "id", 1, "short"), false);
  assert.equal(verifyShare("s", "id", 1, undefined), false);
});
