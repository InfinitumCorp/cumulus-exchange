import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.CUMULUS_BLOB_ROOT = await mkdtemp(path.join(tmpdir(), "cumulus-blob-guards-"));
process.env.CUMULUS_PGLITE_DIR = await mkdtemp(path.join(tmpdir(), "cumulus-pg-guards-"));
process.env.BETTER_AUTH_SECRET = "drive-http-guards-secret-value-32c";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;
delete process.env.GROK_PROJECT_ID;

const http = await import("@/lib/drive/http");
const { auth } = await import("@/lib/auth/server");
const { getSql } = await import("@/lib/db");
const { closeDrive } = await import("@/lib/drive/service");
const { testSessionCookie } = await import("@/lib/drive/test-session");

const base = "http://localhost:8080/api/drive";

async function errorOf(res: Response): Promise<{ status: number; error: string }> {
  const body = (await res.json()) as { error: string };
  assert.equal(res.headers.get("cache-control"), "no-store");
  return { status: res.status, error: body.error };
}

test("cross-site fetches are refused before auth; same-origin and top-level navigation reach auth", async () => {
  const cases: Array<[Record<string, string>, string, number, string]> = [
    [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }, "GET", 403, "cross_site"],
    [{ "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" }, "GET", 403, "cross_site"],
    // A navigation that loads the file into an <object>/<embed> is not a user download.
    [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "object" }, "GET", 403, "cross_site"],
    [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "embed" }, "GET", 403, "cross_site"],
    // A cross-site form POST navigates too; only GET navigations pass.
    [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, "POST", 403, "cross_site"],
    [{ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, "GET", 401, "unauthorized"],
    [{ "sec-fetch-site": "same-origin" }, "GET", 401, "unauthorized"],
    [{ "sec-fetch-site": "none" }, "GET", 401, "unauthorized"],
    [{}, "GET", 401, "unauthorized"],
  ];
  for (const [headers, method, status, error] of cases) {
    const res = await http.getObject(new Request(`${base}/objects/x`, { method, headers }), "x");
    assert.deepEqual(await errorOf(res), { status, error }, JSON.stringify({ headers, method }));
  }
  const shared = await http.getShared(
    new Request(`${base}/shared`, { headers: { "sec-fetch-site": "cross-site", authorization: "Bearer t" } }),
  );
  assert.deepEqual(await errorOf(shared), { status: 403, error: "cross_site" });
});

test("shared downloads need a non-empty Bearer token", async () => {
  for (const authorization of [undefined, "", "Bearer", "Bearer    ", "Basic abc"]) {
    const headers: Record<string, string> = authorization === undefined ? {} : { authorization };
    const res = await http.getShared(new Request(`${base}/shared`, { headers }));
    assert.deepEqual(await errorOf(res), { status: 401, error: "unauthorized" }, String(authorization));
  }
});

test("upload bodies: empty is 400, declared or streamed oversize is 413; bad share password type is 400", async () => {
  await getSql();
  const cookie = await testSessionCookie(auth, "demo.gita@cumuluscloud.app", "Gita");
  const upload = (body: BodyInit | null, extra: Record<string, string> = {}) =>
    http.postObject(
      new Request(`${base}/objects`, {
        method: "POST",
        headers: { cookie, "content-type": "text/plain", "idempotency-key": randomUUID(), "x-display-name": "a.txt", ...extra },
        body,
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit),
    );

  assert.deepEqual(await errorOf(await upload(null)), { status: 400, error: "empty_body" });
  assert.deepEqual(await errorOf(await upload("")), { status: 400, error: "empty_body" });
  assert.deepEqual(await errorOf(await upload("x", { "content-length": "26214401" })), { status: 413, error: "too_large" });

  // A chunked body with no content-length is still cut off once it passes the cap.
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      if (sent > 30) controller.close();
      else controller.enqueue(chunk);
    },
  });
  assert.deepEqual(await errorOf(await upload(stream)), { status: 413, error: "too_large" });
  assert.ok(sent <= 27, `read ${sent} MiB before refusing`);

  const stored = await upload("hello");
  assert.equal(stored.status, 201, await stored.clone().text());
  const { id } = (await stored.json()) as { id: string };
  const share = await http.postShare(
    new Request(`${base}/objects/${id}/shares`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ consent: true, expiresInSeconds: 3600, password: 1234 }),
    }),
    id,
  );
  assert.deepEqual(await errorOf(share), { status: 400, error: "bad_password" });
  // Numbers must be JSON numbers: a numeric string, true or [3600] is not quietly coerced.
  const shareWith = (fields: Record<string, unknown>) =>
    http.postShare(
      new Request(`${base}/objects/${id}/shares`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ consent: true, expiresInSeconds: 3600, ...fields }),
      }),
      id,
    );
  for (const expiresInSeconds of ["3600", [3600], true]) {
    assert.deepEqual(await errorOf(await shareWith({ expiresInSeconds })), { status: 400, error: "bad_expiry" });
  }
  for (const maxDownloads of ["5", true, [2]]) {
    assert.deepEqual(await errorOf(await shareWith({ maxDownloads })), { status: 400, error: "bad_download_limit" });
  }
  const limited = await shareWith({ maxDownloads: 5 });
  assert.equal(limited.status, 201, await limited.clone().text());
  assert.equal(((await limited.json()) as { maxDownloads: number }).maxDownloads, 5);
  await closeDrive();
});
