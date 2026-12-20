import assert from "node:assert/strict";
import { test } from "node:test";
import { assertLoopbackEndpoint, assertNotLiveSupabase } from "../src/guard.mjs";

test("assertNotLiveSupabase refuses by default, matches case-insensitively, ignores empty input", () => {
  assert.throws(() => assertNotLiveSupabase("HTTPS://X.SUPABASE.CO", {}), /Refusing live Supabase/);
  assert.throws(() => assertNotLiveSupabase("db.pooler.supabase.net", {}), /pooler\.supabase/);
  assert.doesNotThrow(() => assertNotLiveSupabase(undefined, {}));
  assert.doesNotThrow(() => assertNotLiveSupabase("http://127.0.0.1:9000", {}));
});

test("assertNotLiveSupabase sees through percent-encoded and fullwidth host spellings", () => {
  assert.throws(() => assertNotLiveSupabase("https://x.supabase%2Eco", {}), /Refusing live Supabase/);
  assert.throws(() => assertNotLiveSupabase("https://x.\uff53upabase.co", {}), /Refusing live Supabase/);
});

test("assertNotLiveSupabase only honours the exact override phrase", () => {
  const url = "https://x.supabase.co";
  assert.throws(() => assertNotLiveSupabase(url, { CUMULUS_ALLOW_SUPABASE: "1" }));
  assert.throws(() => assertNotLiveSupabase(url, { CUMULUS_ALLOW_SUPABASE: "true" }));
  assert.doesNotThrow(() =>
    assertNotLiveSupabase(url, { CUMULUS_ALLOW_SUPABASE: "I-understand-this-touches-prod" }),
  );
});

test("assertLoopbackEndpoint accepts only loopback hosts", () => {
  assert.doesNotThrow(() => assertLoopbackEndpoint("http://127.0.0.1:9000"));
  assert.doesNotThrow(() => assertLoopbackEndpoint("http://localhost:9000"));
  assert.doesNotThrow(() => assertLoopbackEndpoint("http://[::1]:9000"));
  assert.throws(() => assertLoopbackEndpoint("http://[2001:db8::1]:9000"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("http://127.0.0.1.evil.com"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("https://s3.amazonaws.com"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("not a url"));
});
