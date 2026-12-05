import path from "node:path";
import { parseLegacyKey, parseMasterKey } from "../src/crypto.mjs";
import { openDatabase } from "../src/db.mjs";
import { migrateToInf512 } from "../src/migrate-inf512.mjs";
import { createFilesystemDriver } from "../src/storage.mjs";

// node scripts/migrate-inf512.mjs --sqlite <file> --blobs <dir>   (or --database-url <url>)
// Env: CUMULUS_KMS_MASTER_KEY (512-bit), CUMULUS_KMS_LEGACY_KEY (old 32-byte key). Back up first.
const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
if (!args.get("--blobs") || (!args.get("--sqlite") && !args.get("--database-url"))) {
  console.error("Usage: node migrate-inf512.mjs --sqlite <file> --blobs <dir>");
  process.exit(2);
}
const masterKey = parseMasterKey(process.env.CUMULUS_KMS_MASTER_KEY);
const legacyKey = parseLegacyKey(process.env.CUMULUS_KMS_LEGACY_KEY);
if (!legacyKey) {
  console.error("CUMULUS_KMS_LEGACY_KEY is required to migrate old objects.");
  process.exit(2);
}
const db = await openDatabase({ sqlitePath: args.get("--sqlite"), databaseUrl: args.get("--database-url") });
try {
  const storage = createFilesystemDriver(path.resolve(args.get("--blobs")), { masterKey });
  console.log(JSON.stringify(await migrateToInf512({ db, storage, masterKey, legacyKey })));
} finally {
  await db.close();
}
