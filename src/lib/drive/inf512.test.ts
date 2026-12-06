// inf512-v1 tests for cumulus-exchange's Drive at-rest sealing.
//
// Layers tested here:
//   1. Known-answer vectors from the vendored vectors/inf512-v1.json (the contract).
//   2. The inf512 integration module (master resolution, info strings, sealing store).
//   3. Cross-implementation parity: node.ts vs web.ts produce identical envelopes.
//   4. Round-trip through a real LocalBlobStore: what lands on disk is INF5.
//
// Run with: node --experimental-strip-types --import ./scripts/drive-test-register.mjs --test src/lib/drive/inf512.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const vectorsUrl = new URL("../../../third_party/inf512-v1/vectors/inf512-v1.json", import.meta.url);
const VECTORS = JSON.parse(await readFile(vectorsUrl, "utf8")) as {
  sha512: { input: string; digest: string }[];
  hmacSha512: { key: string; data: string; mac: string }[];
  hkdfSha512: { master: string; salt: string; info: string; length: number; okm: string }[];
  gcm: { master: string; info: string; salt: string; nonce: string; plaintext: string; envelope: string }[];
  xtsRaw: { key: string; tweak: string; plaintext: string; ciphertext: string }[];
  xtsEnvelope: {
    master: string;
    info: string;
    salt: string;
    tweak: string;
    plaintext: string;
    envelope: string;
  }[];
  argon2idMaster: {
    password: string;
    salt: string;
    info: string;
    memoryKiB: number;
    passes: number;
    parallelism: number;
    master: string;
  }[];
  negative: { xtsEqualHalvesKey: string };
};

const hex = (value: string) => new Uint8Array(Buffer.from(value, "hex"));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const NODE = await import("../../../third_party/inf512-v1/src/node.ts");
const WEB = await import("../../../third_party/inf512-v1/src/web.ts");
const INF5 = await import("@/lib/drive/inf512");
const { localBlobStore } = await import("@/lib/drive/local-blob");

test("KAT: SHA-512, HMAC-SHA-512, HKDF-SHA-512 vectors", () => {
  for (const vector of VECTORS.sha512) assert.equal(toHex(NODE.sha512(hex(vector.input))), vector.digest);
  for (const vector of VECTORS.hmacSha512) {
    assert.equal(toHex(NODE.hmacSha512(hex(vector.key), hex(vector.data))), vector.mac);
  }
  for (const vector of VECTORS.hkdfSha512) {
    const okm = NODE.hkdfSha512(hex(vector.master), hex(vector.salt), vector.info, vector.length);
    assert.equal(toHex(okm), vector.okm);
  }
});

test("KAT: GCM envelopes reproduce byte-for-byte", () => {
  for (const vector of VECTORS.gcm) {
    const envelope = NODE.sealGcm(hex(vector.master), vector.info, hex(vector.plaintext), {
      salt: hex(vector.salt),
      nonce: hex(vector.nonce),
    });
    assert.equal(toHex(envelope), vector.envelope);
    assert.equal(toHex(NODE.openGcm(hex(vector.master), vector.info, hex(vector.envelope))), vector.plaintext);
  }
});

test("KAT: XTS raw block and XTS+HMAC envelopes reproduce byte-for-byte", () => {
  for (const vector of VECTORS.xtsRaw) {
    const ct = NODE.xtsRaw(hex(vector.key), hex(vector.tweak), hex(vector.plaintext), true);
    assert.equal(toHex(ct), vector.ciphertext);
    assert.equal(
      toHex(NODE.xtsRaw(hex(vector.key), hex(vector.tweak), hex(vector.ciphertext), false)),
      vector.plaintext,
    );
  }
  for (const vector of VECTORS.xtsEnvelope) {
    const envelope = NODE.sealXts(hex(vector.master), vector.info, hex(vector.plaintext), hex(vector.tweak), {
      salt: hex(vector.salt),
    });
    assert.equal(toHex(envelope), vector.envelope);
    assert.equal(
      toHex(NODE.openXts(hex(vector.master), vector.info, hex(vector.envelope))),
      vector.plaintext,
    );
  }
});

test("KAT: tampered GCM envelope must fail authentication", () => {
  for (const vector of VECTORS.gcm) {
    const envelope = hex(vector.envelope);
    envelope[envelope.length - 1] ^= 0x01; // flip one bit in the tag
    assert.throws(() => NODE.openGcm(hex(vector.master), vector.info, envelope), /authentication failed/);
  }
  // Tamper inside the ciphertext body of the second vector too.
  const last = VECTORS.gcm[VECTORS.gcm.length - 1];
  if (last && last.envelope.length > 60) {
    const body = hex(last.envelope);
    body[40] ^= 0x80;
    assert.throws(() => NODE.openGcm(hex(last.master), last.info, body), /authentication failed/);
  }
});

test("KAT: wrong key and wrong info string must fail", () => {
  const vector = VECTORS.gcm[0];
  assert.ok(vector);
  const wrongKey = hex(vector.master);
  wrongKey[0] ^= 0xff;
  assert.throws(
    () => NODE.openGcm(wrongKey, vector.info, hex(vector.envelope)),
    /authentication failed/,
  );
  assert.throws(
    () => NODE.openGcm(hex(vector.master), "inf512-v1|demo|records|other-id", hex(vector.envelope)),
    /authentication failed/,
  );
});

test("XTS rejects equal key halves and short inputs", () => {
  const halves = hex(VECTORS.negative.xtsEqualHalvesKey);
  assert.throws(() => NODE.assertXtsHalvesDiffer(halves), /halves are equal/);
  assert.throws(
    () =>
      NODE.sealXts(
        hex(VECTORS.xtsEnvelope[0].master),
        VECTORS.xtsEnvelope[0].info,
        new Uint8Array(15), // below the 16-byte minimum
        new Uint8Array(16),
      ),
    /XTS needs >= 16 bytes/,
  );
});

test("parity: node sealGcm == web sealGcm byte-for-byte", async () => {
  const vector = VECTORS.gcm[0];
  assert.ok(vector);
  const overrides = { salt: hex(vector.salt), nonce: hex(vector.nonce) };
  const fromNode = NODE.sealGcm(hex(vector.master), vector.info, hex(vector.plaintext), overrides);
  const fromWeb = await WEB.sealGcm(hex(vector.master), vector.info, hex(vector.plaintext), overrides);
  assert.equal(toHex(fromWeb), toHex(fromNode));
  assert.equal(toHex(fromWeb), vector.envelope);
  const openedByNode = NODE.openGcm(hex(vector.master), vector.info, fromWeb);
  assert.equal(toHex(openedByNode), vector.plaintext);
});

test("info strings bind product, purpose and id", () => {
  assert.equal(INF5.storageInfo("drive-object", "drive/abc/o-1"), "inf512-v1|cumulus-exchange|drive-object|drive/abc/o-1");
  assert.throws(() => INF5.storageInfo("bad|purpose", "id"), /\|/);
});

test("master key resolution: base64url, hex, malformed, absent", () => {
  const raw = Buffer.alloc(64, 7);
  const b64u = raw.toString("base64url");
  assert.deepEqual([...INF5.decodeMaster(b64u)], [...raw]);
  assert.deepEqual([...INF5.decodeMaster(raw.toString("base64"))], [...raw]);
  assert.deepEqual([...INF5.decodeMaster(raw.toString("hex"))], [...raw]);

  // Malformed values throw rather than silently disabling encryption.
  assert.throws(() => INF5.decodeMaster(""), /hex or base64/);
  assert.throws(() => INF5.decodeMaster("not-base64-!!"), /hex or base64/);
  assert.throws(() => INF5.inf512MasterFromEnv({ INF512_MASTER_KEY: "c2hvcnQ=" }), /hex or base64|64 bytes/);

  // Absent -> null (plaintext fallback with warning); present -> decoded.
  assert.equal(INF5.inf512MasterFromEnv({}), null);
  assert.ok(INF5.inf512MasterFromEnv({ INF512_MASTER_KEY: b64u }));
});

test("sealingBlobStore writes INF5 envelopes to disk and opens them transparently", async () => {
  const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-inf512-"));
  try {
    process.env.INF512_MASTER_KEY = Buffer.alloc(64, 3).toString("hex");
    const inner = localBlobStore(blobRoot);
    const store = INF5.sealingBlobStore(inner);
    const plain = new TextEncoder().encode("SENTINEL_AT_REST");
    const key = "drive/" + "a".repeat(64) + "/0b6e6d3e-9f4d-4e2f-8b7e-111111111111";

    await store.put(key, plain);
    const onDisk = await readFile(path.join(blobRoot, ...key.split("/")));
    assert.ok(INF5.looksSealedOnDisk(onDisk), "disk bytes should start with the INF5 magic");
    assert.equal(Buffer.from(onDisk).toString("utf8").includes("SENTINEL_AT_REST"), false);

    const opened = await store.get(key);
    assert.equal(new TextDecoder().decode(opened), "SENTINEL_AT_REST");

    await store.remove(key);
    assert.equal(await store.exists(key), false);
  } finally {
    delete process.env.INF512_MASTER_KEY;
    await rm(blobRoot, { recursive: true, force: true });
  }
});

test("sealingBlobStore falls back to plaintext when no master key is configured", async () => {
  const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-inf512-"));
  try {
    delete process.env.INF512_MASTER_KEY;
    const store = INF5.sealingBlobStore(localBlobStore(blobRoot));
    const plain = new TextEncoder().encode("PLAINTEXT_FALLBACK");
    const key = "drive/" + "b".repeat(64) + "/0b6e6d3e-9f4d-4e2f-8b7e-222222222222";
    await store.put(key, plain);
    const onDisk = await readFile(path.join(blobRoot, ...key.split("/")));
    assert.equal(INF5.looksSealedOnDisk(onDisk), false, "no master configured => no envelope");
    assert.equal(Buffer.from(onDisk).toString("utf8"), "PLAINTEXT_FALLBACK");
    assert.equal(new TextDecoder().decode(await store.get(key)), "PLAINTEXT_FALLBACK");
  } finally {
    await rm(blobRoot, { recursive: true, force: true });
  }
});

test("pre-existing plaintext migrates on read without being re-written sealed", async () => {
  const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-inf512-"));
  try {
    process.env.INF512_MASTER_KEY = Buffer.alloc(64, 4).toString("hex");
    const inner = localBlobStore(blobRoot);
    const store = INF5.sealingBlobStore(inner);
    const legacy = new TextEncoder().encode("LEGACY_PLAINTEXT_FROM_BEFORE_INF512");
    const key = "drive/" + "c".repeat(64) + "/0b6e6d3e-9f4d-4e2f-8b7e-333333333333";

    // Write plaintext directly through the INNER store: simulates data that
    // landed before this feature existed.
    await inner.put(key, legacy);
    assert.equal(INF5.hasInf5Header(legacy), false);

    // The sealing store reads it back verbatim (read-path migration).
    assert.equal(new TextDecoder().decode(await store.get(key)), "LEGACY_PLAINTEXT_FROM_BEFORE_INF512");

    // A rewrite through the sealing store upgrades it permanently. The inner
    // store refuses in-place overwrites (object_collision), so remove first —
    // exactly what the service layer does between versions.
    await store.remove(key);
    await store.put(key, legacy);
    const upgraded = await readFile(path.join(blobRoot, ...key.split("/")));
    assert.ok(INF5.looksSealedOnDisk(upgraded));

    // migrateToGcm from the reference library agrees: idempotent on envelopes.
    const env = NODE.migrateToGcm(
      INF5.inf512MasterFromEnv()!,
      INF5.storageInfo("drive-object", key),
      legacy,
    );
    assert.ok(INF5.hasInf5Header(env));
    assert.equal(env, NODE.migrateToGcm(INF5.inf512MasterFromEnv()!, INF5.storageInfo("drive-object", key), env));
  } finally {
    delete process.env.INF512_MASTER_KEY;
    await rm(blobRoot, { recursive: true, force: true });
  }
});

test("a sealed object becomes unreadable after a key change (wrong-key failure surfaces)", async () => {
  const blobRoot = await mkdtemp(path.join(tmpdir(), "cumulus-inf512-"));
  try {
    process.env.INF512_MASTER_KEY = Buffer.alloc(64, 5).toString("hex");
    const store = INF5.sealingBlobStore(localBlobStore(blobRoot));
    const key = "drive/" + "d".repeat(64) + "/0b6e6d3e-9f4d-4e2f-8b7e-444444444444";
    await store.put(key, new TextEncoder().encode("rotate-me"));

    process.env.INF512_MASTER_KEY = Buffer.alloc(64, 6).toString("hex");
    await assert.rejects(() => store.get(key), /authentication failed/);

    // Restore the original key and it reads fine again.
    process.env.INF512_MASTER_KEY = Buffer.alloc(64, 5).toString("hex");
    assert.equal(new TextDecoder().decode(await store.get(key)), "rotate-me");
  } finally {
    delete process.env.INF512_MASTER_KEY;
    await rm(blobRoot, { recursive: true, force: true });
  }
});
