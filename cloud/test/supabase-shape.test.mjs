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
