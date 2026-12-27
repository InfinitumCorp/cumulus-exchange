import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWrite } from "../src/atomic.mjs";
import { sha256 } from "../src/crypto.mjs";
import { openDatabase } from "../src/db.mjs";
import { createFilesystemDriver, createS3Driver } from "../src/storage.mjs";

/**
 * Columns restored per table. A column missing from an older backup takes the table default, so a
 * backup made before trash/star/versions/grants existed still restores.
 */
const COLUMNS = {
  tenants: ["id", "name", "cid", "max_bytes", "max_objects", "used_bytes", "used_objects", "created_at"],
  objects: [
    "tenant_id",
    "bucket",
    "object_key",
    "size_bytes",
    "blob_id",
    "sha256",
    "plaintext_sha256",
    "content_type",
    "envelope_json",
    "created_at",
    "trashed_at",
    "starred",
    "sealed_name",
    "preview_class",
  ],
  shares: [
    "id",
    "tenant_id",
    "bucket",
    "object_key",
    "expires_at",
    "revoked_at",
    "created_at",
    "password_hash",
    "max_downloads",
    "download_count",
  ],
  versions: [
    "id",
    "tenant_id",
    "bucket",
    "object_key",
    "size_bytes",
    "blob_id",
    "sha256",
    "plaintext_sha256",
    "content_type",
    "envelope_json",
    "created_at",
  ],
  grants: ["id", "tenant_id", "bucket", "object_key", "grantee_cid", "role", "created_at", "revoked_at"],
  activity: ["id", "tenant_id", "action", "object_key", "at"],
};

/** Restore order: tenants first (objects and shares reference them). */
const TABLES = ["tenants", "objects", "shares", "versions", "grants", "activity"];

/** Every ciphertext blob the rows point at: live objects and kept versions, once each. */
function blobRows(dump) {
  const seen = new Set();
  const out = [];
  for (const row of [...(dump.objects ?? []), ...(dump.versions ?? [])]) {
    const id = `${row.tenant_id}/${row.blob_id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function blobPath(row) {
  return path.join("blobs", String(row.tenant_id), String(row.blob_id));
}

/** A manifest path as a lookup key, the same whichever OS separator the backup was written with. */
function manifestKey(relative) {
  return relative.split(/[\\/]+/).filter((part) => part && part !== ".").join("/");
}

/** How many fresh snapshots a backup takes before giving up on a Drive that keeps changing. */
const SNAPSHOT_ATTEMPTS = 10;

/**
 * One table snapshot and a verified copy of every blob it names. A running server removes blobs on
 * delete and overwrite; when that happens before a blob is copied, start again from a new snapshot
 * (blobs never change, so those already copied are kept). A blob that is missing while the database
 * still names it is real damage and fails the backup.
 */
async function snapshot({ db, storage, outDir }) {
  const copied = new Map();
  let dump = await db.dump();
  for (let attempt = 1; attempt <= SNAPSHOT_ATTEMPTS; attempt++) {
    const files = [];
    let newer = null;
    for (const row of blobRows(dump)) {
      const relative = blobPath(row);
      if (!copied.has(relative)) {
        let bytes;
        try {
          bytes = await storage.get(row.tenant_id, row.blob_id);
        } catch (error) {
          const latest = await db.dump();
          if (blobRows(latest).some((other) => blobPath(other) === relative)) throw error;
          newer = latest;
          break;
        }
        if (sha256(bytes) !== row.sha256) {
          throw new Error(`Checksum mismatch for blob ${row.blob_id}`);
        }
        await atomicWrite(path.join(outDir, relative), bytes);
        copied.set(relative, { path: relative, sha256: sha256(bytes), bytes: bytes.length });
      }
      files.push(copied.get(relative));
    }
    if (!newer) return { dump, files };
    dump = newer;
  }
  throw new Error(`Drive kept changing during ${SNAPSHOT_ATTEMPTS} backup attempts; run the backup again`);
}

/**
 * A database with no tenants has nothing to back up. Writing it over a backup that has some (a wrong
 * --database-url, or a database that was recreated empty) would destroy the only copy of the tables.
 */
async function refuseEmptyOverBackup(dump, outDir) {
  if (dump.tenants.length > 0) return;
  let previous;
  try {
    previous = JSON.parse(await readFile(path.join(outDir, "tables.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (previous?.tenants?.length) {
    throw new Error(`This database has no tenants but the backup in ${outDir} does; nothing was replaced. Check the database, or use another --dir`);
  }
}

/**
 * Copy metadata and ciphertext blobs (live objects and kept versions). The master key is not included.
 * Safe to run while the server is writing.
 * @param {{ db: { dump: Function }, storage: { get: Function }, outDir: string }} input
 */
export async function backupDrive({ db, storage, outDir }) {
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const { dump, files } = await snapshot({ db, storage, outDir });
  await refuseEmptyOverBackup(dump, outDir);
  const tables = `${JSON.stringify(dump)}\n`;
  await atomicWrite(path.join(outDir, "tables.json"), tables);
  files.push({ path: "tables.json", sha256: sha256(Buffer.from(tables)), bytes: Buffer.byteLength(tables) });
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = {
    format: "cumulus-drive-backup-v1",
    createdAt: new Date().toISOString(),
    files,
    note: "Ciphertext and metadata only. The master key and share secret are not in this backup.",
  };
  await atomicWrite(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function insertRows(q, table, rows) {
  const allowed = COLUMNS[table];
  for (const row of rows ?? []) {
    const columns = allowed.filter((name) => row[name] !== undefined);
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    await q(
      `insert into ${table} (${columns.join(", ")}) values (${placeholders.join(", ")})`,
      columns.map((name) => row[name]),
    );
  }
}

export async function restoreDrive({ db, storage, backupDir }) {
  if (!(await db.isEmpty())) {
    throw new Error("Refusing to restore over a database that already has tenants");
  }
  const manifest = JSON.parse(await readFile(path.join(backupDir, "manifest.json"), "utf8"));
  if (manifest.format !== "cumulus-drive-backup-v1") throw new Error("Unknown backup format");
  const verified = new Map();
  for (const file of manifest.files) {
    const bytes = await readFile(path.join(backupDir, file.path));
    if (sha256(bytes) !== file.sha256 || bytes.length !== file.bytes) {
      throw new Error(`Backup file ${file.path} failed checksum verification`);
    }
    verified.set(manifestKey(file.path), bytes);
  }
  const tables = verified.get("tables.json");
  if (!tables) throw new Error("Backup has no verified tables.json");
  const dump = JSON.parse(tables.toString("utf8"));
  // Only blobs the manifest verified are restored. A row naming any other path, or a blob that is
  // missing, fails the restore before anything is written.
  const blobs = blobRows(dump).map((row) => {
    const bytes = verified.get(manifestKey(blobPath(row)));
    if (!bytes) throw new Error(`Backup is missing blob ${row.blob_id}`);
    return { row, bytes };
  });
  // A restore onto a new host may have no bucket yet (the filesystem driver needs no setup).
  await storage.ensureBucket?.();
  for (const { row, bytes } of blobs) {
    await storage.put(row.tenant_id, row.blob_id, bytes);
  }
  await db.transaction(async (q) => {
    for (const table of TABLES) await insertRows(q, table, dump[table]);
  });
}

function parseCli(argv) {
  const base = path.basename(argv[1] || "");
  let index = 2;
  let command = base.startsWith("restore") ? "restore" : "backup";
  if (argv[2] === "backup" || argv[2] === "restore") {
    command = argv[2];
    index = 3;
  }
  const map = new Map();
  for (; index < argv.length; index += 2) map.set(argv[index], argv[index + 1]);
  return { command, map };
}

/**
 * The blob store the server is configured with: CUMULUS_STORAGE_DRIVER and CUMULUS_S3_* from the
 * environment (keys are never taken from the command line), otherwise the --blobs directory.
 * @returns {{ error: string } | { open: () => object }}
 */
function storageFor(map, env) {
  if (env.CUMULUS_STORAGE_DRIVER !== "s3") {
    const root = map.get("--blobs");
    return root ? { open: () => createFilesystemDriver(root) } : { error: "--blobs <dir> is required" };
  }
  if (map.has("--blobs")) return { error: "CUMULUS_STORAGE_DRIVER is s3: blobs are in the bucket, so remove --blobs" };
  const missing = ["CUMULUS_S3_BUCKET", "CUMULUS_S3_ACCESS_KEY", "CUMULUS_S3_SECRET_KEY"].filter((name) => !env[name]);
  if (missing.length) return { error: `CUMULUS_STORAGE_DRIVER is s3: set ${missing.join(", ")}` };
  return {
    open: () =>
      createS3Driver({
        endpoint: env.CUMULUS_S3_ENDPOINT,
        region: env.CUMULUS_S3_REGION,
        bucket: env.CUMULUS_S3_BUCKET,
        accessKeyId: env.CUMULUS_S3_ACCESS_KEY,
        secretAccessKey: env.CUMULUS_S3_SECRET_KEY,
      }),
  };
}

async function main() {
  const { command, map } = parseCli(process.argv);
  const blobStore = storageFor(map, process.env);
  if (blobStore.error || !map.get("--dir") || (!map.get("--sqlite") && !map.get("--database-url"))) {
    if (blobStore.error) console.error(blobStore.error);
    console.error("Usage: node backup.mjs backup|restore --sqlite <file> --blobs <dir> --dir <backup> (no --blobs with CUMULUS_STORAGE_DRIVER=s3)");
    process.exit(2);
  }
  // Opening a SQLite path creates it, so a mistyped one would be "backed up" as an empty Drive.
  if (command === "backup" && !map.get("--database-url")) {
    const file = await stat(map.get("--sqlite")).catch(() => null);
    if (!file?.isFile()) {
      console.error(`No database file at ${map.get("--sqlite")}; nothing was backed up`);
      process.exit(1);
    }
  }
  // The store is built first: a refused S3 target must not leave a new database file behind.
  const storage = blobStore.open();
  const db = await openDatabase({ sqlitePath: map.get("--sqlite"), databaseUrl: map.get("--database-url") });
  try {
    if (command === "backup") await backupDrive({ db, storage, outDir: map.get("--dir") });
    else await restoreDrive({ db, storage, backupDir: map.get("--dir") });
  } finally {
    await db.close();
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const here = fileURLToPath(import.meta.url);
if (entry === here || path.basename(entry).startsWith("restore")) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
