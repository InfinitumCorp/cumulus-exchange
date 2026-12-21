import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.CUMULUS_BLOB_ROOT = await mkdtemp(path.join(tmpdir(), "cumulus-blob-httpparity-"));
process.env.CUMULUS_PGLITE_DIR = await mkdtemp(path.join(tmpdir(), "cumulus-pg-httpparity-"));
process.env.BETTER_AUTH_SECRET = "drive-http-parity-secret-value-32";
delete process.env.DATABASE_URL;
delete process.env.VERCEL;
delete process.env.GROK_PROJECT_ID;

const { sessionToken, decodeBase64Field } = await import("@/lib/drive/http-parity");
const { SESSION_TOKEN_COOKIE } = await import("@/lib/auth/server");

test("sessionToken reads only this app's cookie and drops the signature", () => {
  assert.equal(sessionToken(null), null);
  assert.equal(sessionToken(""), null);
  assert.equal(sessionToken(`${SESSION_TOKEN_COOKIE}=abc.sig`), "abc");
  assert.equal(sessionToken(`a=1; ${SESSION_TOKEN_COOKIE}=tok%2Esig%3D; b=2`), "tok");
  assert.equal(sessionToken(`${SESSION_TOKEN_COOKIE}=nodot`), "nodot");
  assert.equal(sessionToken(`other-app.session_token=evil.sig`), null);
  assert.equal(sessionToken(`x${SESSION_TOKEN_COOKIE}=evil.sig`), null);
  assert.equal(sessionToken(`${SESSION_TOKEN_COOKIE}=%E0%A4%A; ${SESSION_TOKEN_COOKIE}=good.sig`), "good");
  assert.equal(sessionToken(`${SESSION_TOKEN_COOKIE}=`), null);
});

test("decodeBase64Field accepts only exact padded base64 text", () => {
  assert.equal(decodeBase64Field("aGVsbG8=").toString(), "hello");
  assert.equal(decodeBase64Field("").length, 0);
  for (const bad of [undefined, null, {}, 5, "aGVsbG8", "aGVs bG8=", "aGVs*G8=", "a===", "aGVsbG8=\n"]) {
    assert.throws(() => decodeBase64Field(bad), (e: any) => e.status === 400 && e.code === "bad_bytes");
  }
});
