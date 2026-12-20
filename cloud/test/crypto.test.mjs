import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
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

test("opening with the wrong master key fails as DecryptFailed, not a raw GCM error", () => {
  const { ciphertext, envelope } = createEnvelope(randomBytes(32)).seal(Buffer.from("hello"), "aad");
  assert.throws(
    () => createEnvelope(randomBytes(32)).open(ciphertext, envelope, "aad"),
    (err) => err.name === "HttpError" && err.code === "DecryptFailed",
  );
});

test("share verification rejects other ids, secrets and malformed signatures without throwing", () => {
  const sig = signShare("secret", "s1", 100);
  assert.equal(verifyShare("secret", "s2", 100, sig), false);
  assert.equal(verifyShare("other", "s1", 100, sig), false);
  assert.equal(verifyShare("secret", "s1", 100, sig.toUpperCase()), false);
  assert.equal(verifyShare("secret", "s1", 100, "é".repeat(sig.length)), false);
  assert.equal(verifyShare("secret", "s1", 100, ""), false);
  assert.equal(verifyShare("secret", "s1", 100, null), false);
});

test("parseMasterKey accepts 32-byte hex or base64, trimmed, and rejects everything else", () => {
  const key = randomBytes(32);
  assert.deepEqual(parseMasterKey(key.toString("hex")), key);
  assert.deepEqual(parseMasterKey(key.toString("hex").toUpperCase()), key);
  assert.deepEqual(parseMasterKey(`  ${key.toString("base64")}\n`), key);
  for (const bad of [undefined, null, 42, "", "   "]) {
    assert.throws(() => parseMasterKey(bad), /is required/);
  }
  assert.throws(() => parseMasterKey(randomBytes(16).toString("base64")), /32 bytes/);
  assert.throws(() => parseMasterKey(randomBytes(16).toString("hex")), /32 bytes/);
  assert.throws(() => parseMasterKey("not a key"), /32 bytes/);
});

test("sha256 matches the known digest of the empty input and of a string", () => {
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
