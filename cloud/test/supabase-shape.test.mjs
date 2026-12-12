import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("tenant writes are revoked and the access token hook is not installed", async () => {
  const sql = await readFile(new URL("supabase/migrations/20261108120000_tenant_rls_and_bucket.sql", root), "utf8");
  const config = await readFile(new URL("supabase/config.toml", root), "utf8");
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  assert.match(sql, /revoke insert, update, delete on table cumulus\.tenants from anon, authenticated/);
  assert.match(sql, /for select to authenticated/);
  assert.match(sql, /drop function if exists public\.custom_access_token_hook/);
  assert.match(sql, /from cumulus\.identities where user_id/);
  assert.match(sql, /values \('cumulus-drive', 'cumulus-drive', false, 50000000\)/);
  assert.equal(/create policy[^;]*on storage\.objects/i.test(sql), false);
  assert.equal(config.includes("custom_access_token_hook"), false);
  assert.equal(config.includes("[auth.hook.custom_access_token]"), false);
  assert.equal(config.includes("[storage.buckets.cumulus-drive]"), false);
  assert.match(fn, /\/identities\?user_id=eq\./);
  assert.equal(fn.includes("payload.app_metadata"), false);
  // Share links must default to the host the Worker serves /v1/shared on.
  assert.match(fn, /CUMULUS_PUBLIC_BASE_URL"\) \?\? "https:\/\/drive\.cumuluscloud\.app"/);
  assert.equal(fn.includes("NotImplemented"), false);
});

test("an overwrite on the Edge Function updates the row in place and keeps its share links", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const start = fn.indexOf("async function putObject(");
  const end = fn.indexOf("\nasync function ", start + 1);
  assert.ok(start >= 0 && end > start, "putObject is in the function");
  const body = fn.slice(start, end);
  // Node updates the object row in place; deleting and re-inserting it on the hosted plane
  // dropped the file's share links (and its star and folder) on every plain overwrite.
  assert.equal(/\/shares\?[^\n]*method: "DELETE"/.test(body), false, "no share links are deleted");
  assert.equal(/rest\([^\n]*where, \{ method: "DELETE" \}/.test(body), false, "the object row is not deleted");
  assert.match(body, /method: "PATCH"/);
  // The quota trigger only counts inserts and deletes, so the in-place size change is charged here.
  assert.match(body, /bytes\.byteLength - Number\(previous\.size_bytes\)/);
  assert.match(body, /retainBytes\(owner\.id, -retained\)/);
});

test("share downloads on the Edge Function are counted with a retried compare-and-set", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const start = fn.indexOf("async function countShareDownload(");
  const end = fn.indexOf("\nasync function ", start + 1);
  assert.ok(start >= 0 && end > start, "countShareDownload is in the function");
  const body = fn.slice(start, end);
  // Every count (limited or not) is conditional on the count just read, so concurrent downloads
  // neither pass a stale limit nor overwrite each other's increment.
  assert.match(body, /download_count=eq\.\$\{seen\}/);
  assert.equal(/method: "PATCH"[\s\S]*method: "PATCH"/.test(body), false, "one PATCH path only");
  assert.match(body, /for \(let attempt = 0; attempt < \d+; attempt\+\+\)/);
  assert.match(body, /revoked_at/);
  // The shared() handler goes through it.
  assert.match(fn, /await countShareDownload\(shareId,/);
});

test("an Edge Function share download is counted only after the file is read and verified", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const count = fn.indexOf("await countShareDownload(shareId,");
  const read = fn.lastIndexOf("await plaintextResponse(", count);
  // Reading first means a storage fault or checksum failure (500) never spends a one-time link.
  assert.ok(read >= 0 && read > fn.lastIndexOf("async function", count), "the share handler reads the file before counting");
});

test("Edge Function restore-version never leaves a file with no row", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const start = fn.indexOf('if (call.op === "restore-version")');
  const end = fn.indexOf('await activity(principal, owner.id, "version"', start);
  assert.ok(start >= 0 && end > start, "restore-version is in the function");
  const body = fn.slice(start, end);
  const archive = body.indexOf('"/versions", {');
  const swap = body.indexOf('method: "PATCH"');
  const dropRestored = body.indexOf("version.id)}`, { method: \"DELETE\" }");
  // Archive the live generation, then swap, then drop the restored row: a failure part way
  // leaves a duplicate reference at worst (the old order deleted the row before the swap).
  assert.ok(archive >= 0 && swap > archive && dropRestored > swap, "archive -> swap -> drop restored row");
  // The swap only applies to the generation that was read, so a concurrent upload is not overwritten.
  assert.match(body, /&blob_id=eq\.\$\{encodeURIComponent\(current\.blob_id\)\}/);
  assert.match(body, /409, "Conflict"/);
});

test("Edge Function: parallel deletes, racing overwrites and lone-surrogate keys are handled", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const slice = (name) => {
    const start = fn.indexOf(`function ${name}(`);
    const end = fn.indexOf("\nasync function ", start + 1);
    assert.ok(start >= 0 && end > start, `${name} is in the function`);
    return fn.slice(start, end);
  };
  // deleteObject: a version's bytes are released only by the request whose DELETE removed the row,
  // so N parallel deletes of one file do not release its versions N times.
  const del = slice("deleteObject");
  const removeAt = del.indexOf('/versions?id=eq.');
  const releaseAt = del.indexOf("retainBytes(owner.id, -Number(version.size_bytes))");
  assert.ok(removeAt >= 0 && releaseAt > removeAt, "version row is deleted before its bytes are released");
  assert.match(del.slice(removeAt, releaseAt), /return=representation[\s\S]*if \(!removed\?\.length\) continue;/);
  // putObject: the in-place swap is conditional on the blob it replaces; losing a race is 409 and
  // the catch undoes the charge, the version row and the new blob.
  const put = slice("putObject");
  assert.match(put, /`\$\{where\}&blob_id=eq\.\$\{encodeURIComponent\(previous\.blob_id\)\}`/);
  assert.match(put, /if \(!swapped\?\.length\) throw new ApiError\(409, "Conflict"/);
  // A unique violation (two first uploads of one key) is 409, not 500.
  assert.match(fn, /code === "23505"\) throw new ApiError\(409, "Conflict"/);
  // assertKey refuses a key encodeURIComponent cannot encode (lone surrogate from JSON) with 400.
  const key = fn.slice(fn.indexOf("function assertKey("), fn.indexOf("function requirePurpose("));
  assert.match(key, /encodeURIComponent\(key\);\s*\} catch \{\s*throw new ApiError\(400, "InvalidObjectName"/);
});

test("supabase auth mode: Drive tables are written only by the function (service key)", async () => {
  const fn = await readFile(new URL("supabase/functions/drive/index.ts", root), "utf8");
  const sql = await readFile(new URL("supabase/migrations/20261212120000_drive_writes_through_function.sql", root), "utf8");
  const verify = fn.slice(fn.indexOf("async function verify("), fn.indexOf("async function tenant("));
  // Both auth modes end with the service key; the user's token is used only to read its identity row.
  assert.equal(verify.includes("db: { token, key: anonKey }"), false);
  assert.equal((verify.match(/db: \{ token: serviceKey, key: serviceKey \}/g) ?? []).length, 2);
  assert.match(verify, /!anonKey \|\| !serviceKey\) throw/);
  for (const table of ["objects", "shares", "versions", "grants", "activity"]) {
    assert.match(sql, new RegExp(`revoke insert, update, delete on table cumulus\\.${table} from anon, authenticated;`));
  }
});
