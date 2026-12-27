import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sha256 } from "../src/crypto.mjs";
import { openDatabase } from "../src/db.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));
const BLOB = "0123456789abcdef0123456789abcdef";
const CIPHERTEXT = Buffer.from([0, 255, 1, 254, 13, 10, 2, 253]);

/** Just enough path-style S3 on loopback: bucket head/create and object get/put/delete. */
async function fakeS3(t) {
  const buckets = new Set();
  const objects = new Map();
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const [bucket, ...rest] = new URL(request.url, "http://loopback").pathname.slice(1).split("/");
      const key = rest.join("/");
      const id = `${bucket}/${key}`;
      const reply = (status, body = "") => {
        response.writeHead(status, { "content-length": Buffer.byteLength(body) });
        response.end(body);
      };
      if (!key) {
        if (request.method === "PUT") buckets.add(bucket);
        return reply(buckets.has(bucket) ? 200 : 404);
      }
      if (!buckets.has(bucket)) return reply(404, "<Error><Code>NoSuchBucket</Code></Error>");
      if (request.method === "PUT") {
        objects.set(id, Buffer.concat(chunks));
        return reply(200);
      }
      if (!objects.has(id)) return reply(404, "<Error><Code>NoSuchKey</Code></Error>");
      return reply(200, objects.get(id));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { buckets, objects, endpoint: `http://127.0.0.1:${server.address().port}` };
}

function s3Env(endpoint, bucket) {
  return {
    ...process.env,
    CUMULUS_STORAGE_DRIVER: "s3",
    CUMULUS_S3_ENDPOINT: endpoint,
    CUMULUS_S3_BUCKET: bucket,
    CUMULUS_S3_ACCESS_KEY: "test-access",
    CUMULUS_S3_SECRET_KEY: "test-secret",
  };
}

async function driveWithOneObject() {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-backup-s3-"));
  const sqlite = path.join(dir, "drive.sqlite");
  const db = await openDatabase({ sqlitePath: sqlite });
  await db.insertTenant({ id: "tn_a", name: "alpha", cid: "cid_alpha", maxBytes: 100, maxObjects: 5, createdAt: "2026-12-14T00:00:00.000Z" });
  await db.transaction((q) =>
    q(
      `insert into objects (tenant_id, bucket, object_key, size_bytes, blob_id, sha256, plaintext_sha256, content_type, envelope_json, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      ["tn_a", "drive", "a.txt", CIPHERTEXT.length, BLOB, sha256(CIPHERTEXT), sha256(CIPHERTEXT), "text/plain", "{}", "2026-12-14T00:00:00.000Z"],
    ),
  );
  await db.close();
  return { dir, sqlite, outDir: path.join(dir, "backup") };
}

test("backup and restore read and write the S3 bucket when the Drive uses the S3 driver", async (t) => {
  const s3 = await fakeS3(t);
  const { dir, sqlite, outDir } = await driveWithOneObject();
  s3.buckets.add("live");
  s3.objects.set(`live/tenants/tn_a/${BLOB}`, CIPHERTEXT);

  await run(process.execPath, [script, "backup", "--sqlite", sqlite, "--dir", outDir], { env: s3Env(s3.endpoint, "live") });
  assert.deepEqual(await readFile(path.join(outDir, "blobs", "tn_a", BLOB)), CIPHERTEXT);

  const restored = path.join(dir, "restored.sqlite");
  await run(process.execPath, [script, "restore", "--sqlite", restored, "--dir", outDir], { env: s3Env(s3.endpoint, "rebuilt") });
  assert.deepEqual(s3.objects.get(`rebuilt/tenants/tn_a/${BLOB}`), CIPHERTEXT);
  const db = await openDatabase({ sqlitePath: restored });
  assert.equal((await db.dump()).objects.length, 1);
  await db.close();
});

test("the S3 driver refuses --blobs and missing settings before touching anything", async (t) => {
  const s3 = await fakeS3(t);
  const { dir, sqlite, outDir } = await driveWithOneObject();
  const target = path.join(dir, "new.sqlite");

  await assert.rejects(
    run(process.execPath, [script, "restore", "--sqlite", target, "--blobs", path.join(dir, "blobs"), "--dir", outDir], {
      env: s3Env(s3.endpoint, "live"),
    }),
    (error) => error.code === 2 && /--blobs/.test(error.stderr),
  );
  await assert.rejects(
    run(process.execPath, [script, "backup", "--sqlite", sqlite, "--dir", outDir], {
      env: { ...s3Env(s3.endpoint, "live"), CUMULUS_S3_BUCKET: "" },
    }),
    (error) => error.code === 2 && /CUMULUS_S3_BUCKET/.test(error.stderr),
  );
  await assert.rejects(stat(target), { code: "ENOENT" });
  await assert.rejects(stat(outDir), { code: "ENOENT" });
});
