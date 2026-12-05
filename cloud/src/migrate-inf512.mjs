import { createEnvelope, digest, digestMatches } from "./crypto.mjs";

/**
 * Re-seal old objects (v1: random data key, AES-256-GCM, 256-bit master) as inf512-v1.
 * Safe to re-run. A blob is overwritten only after the new bytes decrypt back to the same plaintext.
 * Needs the old 32-byte key (CUMULUS_KMS_LEGACY_KEY) and the new 512-bit master.
 * @returns {Promise<{ migrated: number, skipped: number }>}
 */
export async function migrateToInf512({ db, storage, masterKey, legacyKey }) {
  const envelope = createEnvelope(masterKey, legacyKey);
  let migrated = 0;
  let skipped = 0;
  for (const table of ["objects", "versions"]) {
    const rows = await db.query(`select * from ${table}`, []);
    for (const row of rows) {
      const env = JSON.parse(row.envelope_json);
      if (!envelope.isLegacy(env)) {
        skipped += 1;
        continue;
      }
      const aad = `${row.tenant_id}\n${row.blob_id}`;
      const old = await storage.get(row.tenant_id, row.blob_id);
      if (!digestMatches(old, row.sha256)) throw new Error(`Checksum mismatch for blob ${row.blob_id}`);
      const plain = envelope.open(old, env, aad);
      if (!digestMatches(plain, row.plaintext_sha256)) throw new Error(`Plaintext mismatch for blob ${row.blob_id}`);
      const sealed = envelope.seal(plain, aad);
      if (!envelope.open(sealed.ciphertext, sealed.envelope, aad).equals(plain)) {
        throw new Error(`Round trip failed for blob ${row.blob_id}`);
      }
      await storage.put(row.tenant_id, row.blob_id, sealed.ciphertext);
      await db.query(`update ${table} set sha256 = $1, plaintext_sha256 = $2, envelope_json = $3 where blob_id = $4`, [
        digest(sealed.ciphertext),
        digest(plain),
        JSON.stringify(sealed.envelope),
        row.blob_id,
      ]);
      migrated += 1;
    }
  }
  return { migrated, skipped };
}
