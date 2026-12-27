import assert from "node:assert/strict";
import test from "node:test";
import { assertLoopbackEndpoint, assertNotLiveSupabase } from "../src/guard.mjs";
import { SUPABASE_PROJECT } from "../src/limits.mjs";

const ALLOW = "I-understand-this-touches-prod";

test("assertNotLiveSupabase ignores empty and local targets", () => {
  assert.doesNotThrow(() => assertNotLiveSupabase(undefined, {}));
  assert.doesNotThrow(() => assertNotLiveSupabase("", {}));
  assert.doesNotThrow(() => assertNotLiveSupabase("postgres://u:p@127.0.0.1:5432/db", {}));
});

test("assertNotLiveSupabase matches case-insensitively and covers pooler hosts and the project ref", () => {
  assert.throws(() => assertNotLiveSupabase("HTTPS://X.SUPABASE.CO", {}), /Refusing live Supabase/);
  assert.throws(() => assertNotLiveSupabase("postgres://aws-0.pooler.supabase.net/db", {}), /Refusing/);
  assert.throws(() => assertNotLiveSupabase(`db.${SUPABASE_PROJECT.ref}.example`, {}), /Refusing/);
});

test("assertNotLiveSupabase only yields to the exact override phrase", () => {
  const url = "https://x.supabase.co";
  assert.doesNotThrow(() => assertNotLiveSupabase(url, { CUMULUS_ALLOW_SUPABASE: ALLOW }));
  for (const bad of ["1", "true", "", ALLOW.toLowerCase()]) {
    assert.throws(() => assertNotLiveSupabase(url, { CUMULUS_ALLOW_SUPABASE: bad }), /Refusing/);
  }
});

test("assertLoopbackEndpoint accepts only 127.0.0.1 and localhost", () => {
  assert.doesNotThrow(() => assertLoopbackEndpoint("http://127.0.0.1:9000"));
  assert.doesNotThrow(() => assertLoopbackEndpoint("http://localhost:9000/bucket"));
  assert.throws(() => assertLoopbackEndpoint("http://s3.example.com"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("http://127.0.0.1.evil.com"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("not a url"));
});
