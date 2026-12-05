import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEnvelope, digest, sha256, signShare, verifyShare } from "../src/crypto.mjs";
import { generateMasterKey } from "../src/inf512.mjs";
import { migrateToInf512 } from "../src/migrate-inf512.mjs";
import { createFilesystemDriver } from "../src/storage.mjs";

const blobId = "ab".repeat(16);

test("filesystem driver: XTS+HMAC at rest, tamper fails, legacy plain files still read", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "inf512-fs-"));
  const master = generateMasterKey();
  const fs = createFilesystemDriver(dir, { masterKey: master });
  await fs.put("t1", blobId, Buffer.from("secret bytes"));
  const file = path.join(dir, "tenants", "t1", blobId);
  const raw = await readFile(file);
  assert.equal(raw.subarray(0, 4).toString(), "INF5");
  assert.equal(raw.includes(Buffer.from("secret bytes")), false);
  assert.equal((await fs.get("t1", blobId)).toString(), "secret bytes");
  raw[50] ^= 1;
  await writeFile(file, raw);
  await assert.rejects(() => fs.get("t1", blobId));
  await assert.rejects(() => createFilesystemDriver(dir, { masterKey: generateMasterKey() }).get("t1", blobId));
  await writeFile(file, "legacy plaintext-ish");
  assert.equal((await fs.get("t1", blobId)).toString(), "legacy plaintext-ish");
});

test("envelope: round trip, tamper, wrong key, AAD binding; legacy opens", () => {
  const master = generateMasterKey();
  const env = createEnvelope(master);
  const s = env.seal(Buffer.from("hi"), "t\nb");
  assert.equal(s.envelope.v, 2);
  assert.equal(env.open(s.ciphertext, s.envelope, "t\nb").toString(), "hi");
  assert.throws(() => env.open(s.ciphertext, s.envelope, "t\nOTHER"));
  assert.throws(() => createEnvelope(generateMasterKey()).open(s.ciphertext, s.envelope, "t\nb"));
  const bad = Buffer.from(s.ciphertext);
  bad[bad.length - 1] ^= 1;
  assert.throws(() => env.open(bad, s.envelope, "t\nb"));
  assert.throws(() => createEnvelope(randomBytes(32)));
});

function legacySeal(master, plain, aad) {
  const dek = randomBytes(32);
  const wn = randomBytes(12);
  const wc = createCipheriv("aes-256-gcm", master, wn);
  const wbody = Buffer.concat([wc.update(dek), wc.final()]);
  const wrappedDek = `v1:${Buffer.concat([wn, wc.getAuthTag(), wbody]).toString("base64")}`;
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", dek, nonce);
  c.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([c.update(plain), c.final()]);
  return { ciphertext, envelope: { v: 1, alg: "AES-256-GCM", wrappedDek, nonce: nonce.toString("base64"), tag: c.getAuthTag().toString("base64") } };
}

test("migration: v1 objects re-seal as inf512-v1 without losing data; re-run is a no-op", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "inf512-mig-"));
  const legacyKey = randomBytes(32);
  const master = generateMasterKey();
  const storage = createFilesystemDriver(dir);
  const plain = Buffer.from("precious data");
  const old = legacySeal(legacyKey, plain, `t1\n${blobId}`);
  await storage.put("t1", blobId, old.ciphertext);
  const rows = [{ tenant_id: "t1", blob_id: blobId, sha256: sha256(old.ciphertext), plaintext_sha256: sha256(plain), envelope_json: JSON.stringify(old.envelope) }];
  const db = {
    async query(sql, params) {
      if (sql.startsWith("select")) return sql.includes("objects") ? rows : [];
      const [d, pd, ej] = params;
      Object.assign(rows[0], { sha256: d, plaintext_sha256: pd, envelope_json: ej });
      return [];
    },
  };
  assert.throws(() => createEnvelope(master).open(old.ciphertext, old.envelope, `t1\n${blobId}`));
  assert.deepEqual(await migrateToInf512({ db, storage, masterKey: master, legacyKey }), { migrated: 1, skipped: 0 });
  assert.equal(rows[0].sha256.length, 128);
  const env = createEnvelope(master);
  const now = await storage.get("t1", blobId);
  assert.equal(env.open(now, JSON.parse(rows[0].envelope_json), `t1\n${blobId}`).toString(), "precious data");
  assert.equal(rows[0].plaintext_sha256, digest(plain));
  assert.deepEqual(await migrateToInf512({ db, storage, masterKey: master, legacyKey }), { migrated: 0, skipped: 1 });
});

test("share signatures: HMAC-SHA-512, legacy HMAC-SHA-256 links verify, tamper fails", () => {
  const secret = "share-secret-value";
  const sig = signShare(secret, "s1", 99);
  assert.equal(sig.length, 128);
  assert.ok(verifyShare(secret, "s1", 99, sig));
  assert.ok(!verifyShare(secret, "s1", 100, sig));
  assert.ok(!verifyShare("other-secret-value", "s1", 99, sig));
  const old = createHmac("sha256", secret).update("s1.99").digest("hex");
  assert.ok(verifyShare(secret, "s1", 99, old));
});
