import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenant, fixture } from "./helpers.mjs";

// The sealed name and preview class describe one upload's bytes, so they are stored with them.

async function drive(t) {
  const fx = await fixture(t, { projectBytes: 10_000, maxFileBytes: 1000, defaultTenantBytes: 5_000, defaultTenantObjects: 20 });
  assert.equal((await createTenant(fx.port, fx.bootstrapToken, { name: "alpha", cid: "cid_alpha" })).status, 201);
  const { db, storage } = fx.app.drive;
  const tenant = await db.getTenantByCid("cid_alpha");
  const put = (text, extras) => fx.app.drive.putObject(tenant, "drive", "a.txt", Buffer.from(text), "text/plain", extras);
  const row = async () => (await db.listObjects(tenant.id, "drive", "active"))[0];
  return { storage, put, row };
}

test("an upload that finishes late does not put its name on a newer upload's bytes", async (t) => {
  const { storage, put, row } = await drive(t);
  await put("zero", { sealedName: "name-zero", previewClass: "text" });

  // The second upload lands after the first has committed, while it removes the replaced bytes.
  const remove = storage.delete.bind(storage);
  let raced = false;
  storage.delete = async (tenantId, blobId) => {
    if (!raced) {
      raced = true;
      await put("second!", { sealedName: "name-second", previewClass: "note" });
    }
    return remove(tenantId, blobId);
  };
  await put("first", { sealedName: "name-first", previewClass: "image" });

  const saved = await row();
  assert.equal(raced, true);
  assert.equal(Number(saved.size_bytes), "second!".length);
  assert.equal(saved.sealed_name, "name-second");
  assert.equal(saved.preview_class, "note");
});

test("an overwrite keeps the sealed name or preview class it does not send, like the hosted function", async (t) => {
  const { put, row } = await drive(t);
  await put("one", { sealedName: "name-one", previewClass: "text" });

  await put("two", { previewClass: "note" });
  assert.equal((await row()).sealed_name, "name-one");
  assert.equal((await row()).preview_class, "note");

  await put("three", { sealedName: "name-three" });
  assert.equal((await row()).sealed_name, "name-three");
  assert.equal((await row()).preview_class, "note");

  await put("four");
  assert.equal((await row()).sealed_name, "name-three");
  assert.equal((await row()).preview_class, "note");
});
