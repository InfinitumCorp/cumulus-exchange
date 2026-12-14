import assert from "node:assert/strict";
import { test } from "node:test";
import { driveHeaders, driveObjectUrl, parseVersions, previewShareHref, refusalReason } from "./drive-client.ts";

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
