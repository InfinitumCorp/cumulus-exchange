import assert from "node:assert/strict";
import { test } from "node:test";
import { qualify } from "../src/db.mjs";

test("qualify schema-qualifies every Cumulus table name", () => {
  assert.equal(qualify("select * from tenants where cid = $1"), "select * from cumulus.tenants where cid = $1");
  assert.equal(qualify("select * from objects"), "select * from cumulus.objects");
  assert.equal(qualify("select * from shares"), "select * from cumulus.shares");
  assert.equal(qualify("select * from versions"), "select * from cumulus.versions");
  assert.equal(qualify("select * from grants"), "select * from cumulus.grants");
  assert.equal(qualify("select * from activity"), "select * from cumulus.activity");
});

test("qualify rewrites every occurrence, including DDL and joins", () => {
  assert.equal(
    qualify("alter table objects add column if not exists trashed_at text"),
    "alter table cumulus.objects add column if not exists trashed_at text",
  );
  assert.equal(
    qualify("create table if not exists versions (id text primary key)"),
    "create table if not exists cumulus.versions (id text primary key)",
  );
  assert.equal(
    qualify("select id from tenants where id in (select tenant_id from objects)"),
    "select id from cumulus.tenants where id in (select tenant_id from cumulus.objects)",
  );
});

test("qualify leaves column names and identifiers that merely contain a table name alone", () => {
  assert.equal(qualify("select tenant_id, object_key from objects"), "select tenant_id, object_key from cumulus.objects");
  assert.equal(qualify("select shares_count from tenants"), "select shares_count from cumulus.tenants");
  assert.equal(qualify("select tenants_extra from tenants"), "select tenants_extra from cumulus.tenants");
  assert.equal(qualify("select sealed_name, preview_class from objects"), "select sealed_name, preview_class from cumulus.objects");
});

test("qualify keeps positional placeholders and SQL without table names untouched", () => {
  assert.equal(qualify("update tenants set used_bytes = $1 where id = $2"), "update cumulus.tenants set used_bytes = $1 where id = $2");
  assert.equal(qualify("select 1"), "select 1");
  assert.equal(qualify(""), "");
});

test("qualify leaves table names inside single-quoted string literals alone", () => {
  assert.equal(
    qualify("update objects set note = 'moved from objects' where id = $1"),
    "update cumulus.objects set note = 'moved from objects' where id = $1",
  );
  assert.equal(qualify("select 'tenants' as label from tenants"), "select 'tenants' as label from cumulus.tenants");
  assert.equal(qualify("select 'it''s in objects' from shares"), "select 'it''s in objects' from cumulus.shares");
});

test("qualify does not qualify a name that is already schema-qualified", () => {
  assert.equal(qualify("select * from cumulus.objects"), "select * from cumulus.objects");
  assert.equal(qualify(qualify("select * from objects")), "select * from cumulus.objects");
});
