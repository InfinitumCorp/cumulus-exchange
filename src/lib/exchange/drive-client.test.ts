import assert from "node:assert/strict";
import { test } from "node:test";
import { driveHeaders, driveObjectUrl, parseInvites, parseVersions, previewShareHref, refusalReason, parseShared, sharedObjectUrl } from "./drive-client.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("refusal reasons come from either error shape, trimmed and capped", async () => {
  assert.equal(
    await refusalReason(json(501, { error: { code: "NotImplemented", message: "Sharing with another Cumulus ID is not available on this Drive yet; use a share link" } }), "x"),
    "Sharing with another Cumulus ID is not available on this Drive yet; use a share link",
  );
  assert.equal(await refusalReason(json(403, { message: "  Quota\\n reached  " }), "x"), "Quota\\n reached");
  assert.equal(await refusalReason(json(403, { message: "a\n\n b" }), "x"), "a b");
  const long = await refusalReason(json(400, { message: "y".repeat(500) }), "x");
  assert.equal(long.length, 200);
  assert.ok(long.endsWith("…"));
});

test("unreadable or empty bodies fall back", async () => {
  assert.equal(await refusalReason(new Response("<html>", { status: 502 }), "fallback"), "fallback");
  assert.equal(await refusalReason(json(500, { error: { message: 7 } }), "fallback"), "fallback");
  assert.equal(await refusalReason(json(500, {}), "fallback"), "fallback");
  assert.equal(await refusalReason(new Response(null, { status: 403 }), "fallback"), "fallback");
});

test("object URLs encode bucket and key as single path segments", () => {
  assert.equal(driveObjectUrl("drive"), "/api/drive/v1/objects/drive");
  assert.equal(driveObjectUrl("drive", "a/b c?.txt"), "/api/drive/v1/objects/drive/a%2Fb%20c%3F.txt");
  assert.equal(driveObjectUrl("x/../y", "../k"), "/api/drive/v1/objects/x%2F..%2Fy/..%2Fk");
  assert.equal(driveObjectUrl("drive", ""), "/api/drive/v1/objects/drive/");
});

test("drive headers carry the bearer token and purpose", () => {
  assert.deepEqual(driveHeaders("tok", "drive.share"), { authorization: "Bearer tok", "x-cumulus-purpose": "drive.share" });
});

test("share links are served through this app's Drive proxy", () => {
  assert.equal(previewShareHref("https://cloud.cumuluscloud.app/v1/shared?t=abc"), "/api/drive/v1/shared?t=abc");
  assert.equal(previewShareHref("/v1/shared?t=abc&p=1"), "/api/drive/v1/shared?t=abc&p=1");
  // Anything else is left as given.
  assert.equal(previewShareHref("https://cloud.cumuluscloud.app/v1/objects/x"), "https://cloud.cumuluscloud.app/v1/objects/x");
  assert.equal(previewShareHref("/v1/shared/extra"), "/v1/shared/extra");
});

test("version lists keep the server order and drop rows that cannot be acted on", () => {
  assert.deepEqual(
    parseVersions({
      versions: [
        { id: "ver_b", size_bytes: 12, content_type: "text/plain", created_at: "2026-12-14T04:00:00.000Z" },
        { id: "ver_a", size_bytes: "7", created_at: null },
        { id: "", size_bytes: 1 },
        null,
      ],
    }),
    [
      { id: "ver_b", sizeBytes: 12, createdAt: "2026-12-14T04:00:00.000Z" },
      { id: "ver_a", sizeBytes: 7, createdAt: "" },
    ],
  );
  assert.deepEqual(parseVersions({ versions: [] }), []);
});

test("a reply that is not a version list is not an empty history", () => {
  for (const body of [null, undefined, {}, { versions: "none" }, "<html>"]) assert.equal(parseVersions(body), null);
});

test("invites list one row per person and file; a garbled reply is not an empty list", () => {
  const grant = (id: string, key: string, cid: string) => ({ id, bucket: "drive", object_key: key, grantee_cid: cid, role: "viewer", created_at: "2026-12-16T00:00:00Z" });
  assert.deepEqual(
    parseInvites({ grants: [grant("gr_3", "a.txt", "cid_b"), grant("gr_2", "a.txt", "cid_b"), grant("gr_1", "a.txt", "cid_c"), grant("gr_0", "b.txt", "cid_b"), { id: "gr_x" }, null] }),
    [
      { id: "gr_3", bucket: "drive", key: "a.txt", cid: "cid_b", role: "viewer" },
      { id: "gr_1", bucket: "drive", key: "a.txt", cid: "cid_c", role: "viewer" },
      { id: "gr_0", bucket: "drive", key: "b.txt", cid: "cid_b", role: "viewer" },
    ],
  );
  assert.deepEqual(parseInvites({ grants: [] }), []);
  for (const bad of [null, undefined, {}, { grants: "no" }, { error: { code: "AccessDenied" } }]) assert.equal(parseInvites(bad), null);
});

test("shared files list one row per owner and file, and download through their invite", () => {
  const grant = (id: string, owner: string, key: string) => ({ id, tenant_id: owner, bucket: "drive", object_key: key, role: "viewer" });
  const found = parseShared({ grants: [grant("gr_3", "tn_a", "a.txt"), grant("gr_2", "tn_a", "a.txt"), grant("gr_1", "tn_b", "a.txt"), { id: "gr_x" }, null] });
  assert.deepEqual(found, [
    { id: "gr_3", bucket: "drive", key: "a.txt", role: "viewer" },
    { id: "gr_1", bucket: "drive", key: "a.txt", role: "viewer" },
  ]);
  assert.equal(sharedObjectUrl({ id: "gr_3", bucket: "drive", key: "docs/a b.txt", role: "viewer" }), "/api/drive/v1/objects/drive/docs%2Fa%20b.txt?grant=gr_3");
  assert.deepEqual(parseShared({ grants: [] }), []);
  for (const bad of [null, undefined, {}, { grants: "no" }, { error: { code: "AccessDenied" } }]) assert.equal(parseShared(bad), null);
});
