import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.CUMULUS_BLOB_ROOT = await mkdtemp(path.join(tmpdir(), "cumulus-blob-cd-"));
process.env.CUMULUS_PGLITE_DIR = await mkdtemp(path.join(tmpdir(), "cumulus-pg-cd-"));
process.env.BETTER_AUTH_SECRET ??= "drive-content-disposition-secret-32c";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;

const { contentDisposition, jsonNumber, jsonText, readJsonObject } = await import("@/lib/drive/http");

/** Every header value must be ISO-8859-1 bytes; `new Headers` throws otherwise. */
function assertHeaderSafe(value: string): void {
  assert.doesNotThrow(() => new Headers({ "content-disposition": value }));
  assert.match(value, /^[\x20-\x7e]*$/);
}

test("plain ASCII names get a quoted filename only", () => {
  assert.equal(contentDisposition("report.pdf"), 'attachment; filename="report.pdf"');
});

test("quotes, backslashes and line breaks cannot break out of the quoted filename", () => {
  for (const name of ['a"b.txt', "a\\b.txt", "a\r\nSet-Cookie: x=1.txt"]) {
    const value = contentDisposition(name);
    assertHeaderSafe(value);
    const quoted = /filename="([^"]*)"/.exec(value)?.[1] ?? "";
    assert.doesNotMatch(quoted, /["\\\r\n]/);
    assert.doesNotMatch(value, /\r|\n/);
  }
});

test("non-ASCII names keep an ASCII fallback and the real name in filename*", () => {
  const value = contentDisposition("отчёт.txt");
  assertHeaderSafe(value);
  assert.match(value, /^attachment; filename="_+\.txt"; filename\*=UTF-8''/);
  const encoded = value.split("filename*=UTF-8''")[1] ?? "";
  assert.equal(decodeURIComponent(encoded), "отчёт.txt");
});

test("RFC 5987 attr-chars: ' ( ) * are percent-encoded in filename*", () => {
  const value = contentDisposition("é's (copy)*.txt");
  assertHeaderSafe(value);
  const encoded = value.split("filename*=UTF-8''")[1] ?? "";
  assert.doesNotMatch(encoded, /['()*]/);
  assert.equal(decodeURIComponent(encoded), "é's (copy)*.txt");
});

test("emoji and bidi controls stay header-safe", () => {
  for (const name of ["😀.png", "evil‮txt.exe", "\uD800lone.txt"]) assertHeaderSafe(contentDisposition(name));
});

test("readJsonObject: empty body is {}, non-objects and bad JSON are 400", async () => {
  const req = (body?: string) => new Request("http://localhost/x", { method: "POST", body });
  assert.deepEqual(await readJsonObject(req(), 1024), {});
  assert.deepEqual(await readJsonObject(req(""), 1024), {});
  for (const body of ["null", "[]", "3", '"s"', "{", "true"]) {
    await assert.rejects(readJsonObject(req(body), 1024), (err: { status?: number }) => err.status === 400, body);
  }
  const declared = new Request("http://localhost/x", { method: "POST", body: "{}", headers: { "content-length": "99999" } });
  await assert.rejects(readJsonObject(declared, 1024), (err: { status?: number }) => err.status === 413);
});

test("readJsonObject: streamed body without content-length is capped in bytes", async () => {
  const stream = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        // Two chunks so the cap is enforced across reads, not on one buffer.
        controller.enqueue(bytes.slice(0, Math.ceil(bytes.length / 2)));
        controller.enqueue(bytes.slice(Math.ceil(bytes.length / 2)));
        controller.close();
      },
    });
  };
  const req = (text: string) =>
    new Request("http://localhost/x", { method: "POST", body: stream(text), duplex: "half" } as RequestInit);
  const status = (err: { status?: number }) => err.status === 413;
  // 12 UTF-16 units but 16 bytes ("é" is 2 bytes): a string-length check would pass a 14-byte cap.
  const body = JSON.stringify({ a: "éééé" });
  assert.equal(body.length, 12);
  assert.equal(new TextEncoder().encode(body).length, 16);
  await assert.rejects(readJsonObject(req(body), 14), status);
  assert.deepEqual(await readJsonObject(req(body), 64), { a: "éééé" });
});

test("jsonNumber: only real numbers pass, everything else is NaN", () => {
  assert.equal(jsonNumber(3600), 3600);
  assert.equal(jsonNumber(0), 0);
  for (const v of ["3600", true, [3600], null, undefined, {}]) assert.ok(Number.isNaN(jsonNumber(v)), String(v));
});

test("jsonText: strings pass, missing takes the fallback, other types are 400 bad_field", () => {
  assert.equal(jsonText("name"), "name");
  assert.equal(jsonText(""), "");
  assert.equal(jsonText(undefined), "");
  assert.equal(jsonText(null, "Untitled"), "Untitled");
  for (const v of [{}, [1, 2], 123, true]) {
    assert.throws(() => jsonText(v), (err: { status?: number; code?: string }) => err.status === 400 && err.code === "bad_field");
  }
});
