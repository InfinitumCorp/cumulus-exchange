import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import {
  context, ctEqual, deriveKey, generateMasterKey, hmac512, isInf5, openFile, openRecord,
  parseMasterKey512, sealFile, sealRecord, sha512, xtsCrypt,
} from "../src/inf512.mjs";

const ctx = context("cumulus-exchange", "test", "obj1");

test("known answers: SHA-512 abc, HMAC-SHA-512 RFC 4231 case 1", () => {
  assert.equal(
    sha512(Buffer.from("abc")),
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
  );
  assert.equal(
    hmac512(Buffer.alloc(20, 0x0b), Buffer.from("Hi There")).toString("hex"),
    "87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854",
  );
});

test("known answer: IEEE 1619 XTS-AES-256 vector 10 (first blocks)", () => {
  const key = Buffer.from(
    "27182818284590452353602874713526" + "62497757247093699959574966967627" +
      "31415926535897932384626433832795" + "02884197169399375105820974944592",
    "hex",
  );
  const tweak = Buffer.from("ff000000000000000000000000000000", "hex");
  const plain = Buffer.alloc(512);
  for (let i = 0; i < 512; i += 1) plain[i] = i & 0xff;
  const ct = xtsCrypt(key, tweak, plain);
  assert.equal(ct.subarray(0, 32).toString("hex"), "1c3b3a102f770386e4836c99e370cf9bea00803f5e482357a4ae12d414a3e63b");
  assert.ok(xtsCrypt(key, tweak, ct, true).equals(plain));
});

test("equal XTS halves are rejected", () => {
  const half = randomBytes(32);
  assert.throws(() => xtsCrypt(Buffer.concat([half, half]), Buffer.alloc(16), Buffer.alloc(32)), { code: "xts_equal_halves" });
});

test("master key must be 512 bits", () => {
  assert.equal(parseMasterKey512(generateMasterKey().toString("hex")).length, 64);
  assert.equal(parseMasterKey512(generateMasterKey().toString("base64")).length, 64);
  assert.throws(() => parseMasterKey512(randomBytes(32).toString("base64")), { code: "master_length" });
  assert.throws(() => parseMasterKey512(""), { code: "master_missing" });
});

test("HKDF-SHA-512 subkeys differ per context and salt", () => {
  const m = generateMasterKey();
  const salt = randomBytes(16);
  assert.ok(!deriveKey(m, salt, "a", 32).equals(deriveKey(m, salt, "b", 32)));
  assert.ok(!deriveKey(m, salt, "a", 32).equals(deriveKey(m, randomBytes(16), "a", 32)));
  assert.ok(ctEqual("ab", "ab") && !ctEqual("ab", "ac"));
});

test("record: round trip, tamper, wrong key, wrong context, unique nonce", () => {
  const m = generateMasterKey();
  const msg = Buffer.from("hello record");
  const sealed = sealRecord(m, ctx, msg);
  assert.ok(isInf5(sealed));
  assert.ok(openRecord(m, ctx, sealed).equals(msg));
  for (const pos of [0, 5, 10, 30, sealed.length - 1]) {
    const bad = Buffer.from(sealed);
    bad[pos] ^= 1;
    assert.throws(() => openRecord(m, ctx, bad));
  }
  assert.throws(() => openRecord(generateMasterKey(), ctx, sealed), { code: "auth_failed" });
  assert.throws(() => openRecord(m, context("cumulus-exchange", "other", "obj1"), sealed), { code: "auth_failed" });
  const nonces = new Set();
  for (let i = 0; i < 200; i += 1) nonces.add(sealRecord(m, ctx, msg).subarray(8, 36).toString("hex"));
  assert.equal(nonces.size, 200);
});

test("file: round trip across sizes, tamper anywhere, wrong key, unique salts", () => {
  const m = generateMasterKey();
  for (const n of [0, 1, 15, 16, 17, 4095, 4096, 4097, 9000]) {
    const plain = randomBytes(n);
    const sealed = sealFile(m, ctx, plain);
    assert.ok(openFile(m, ctx, sealed).equals(plain), `size ${n}`);
  }
  const sealed = sealFile(m, ctx, randomBytes(5000));
  for (const pos of [0, 9, 30, 41, 2000, sealed.length - 1]) {
    const bad = Buffer.from(sealed);
    bad[pos] ^= 0x80;
    assert.throws(() => openFile(m, ctx, bad), `flip at ${pos}`);
  }
  assert.throws(() => openFile(generateMasterKey(), ctx, sealed), { code: "auth_failed" });
  assert.throws(() => openFile(m, ctx, sealed.subarray(0, sealed.length - 1)));
  const salts = new Set();
  for (let i = 0; i < 100; i += 1) salts.add(sealFile(m, ctx, Buffer.from("x")).subarray(8, 32).toString("hex"));
  assert.equal(salts.size, 100);
});

test("identical sectors in one file encrypt differently (per-sector tweak)", () => {
  const m = generateMasterKey();
  const sealed = sealFile(m, ctx, Buffer.alloc(8192, 7));
  assert.ok(!sealed.subarray(40, 40 + 4096).equals(sealed.subarray(40 + 4096, 40 + 8192)));
});
