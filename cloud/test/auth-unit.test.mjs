import test from "node:test";
import assert from "node:assert/strict";
import { safeEqual, authenticate, requirePurpose, PURPOSE_ACTIONS } from "../src/auth.mjs";
import { HttpError } from "../src/errors.mjs";

test("safeEqual compares equal, unequal and different-length values", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual(12, "12"), true);
});

test("authenticate rejects missing or non-bearer authorization", async () => {
  const verifier = async () => ({});
  for (const headers of [{}, { authorization: "Basic abc" }]) {
    await assert.rejects(
      authenticate({ headers }, { verifier }),
      (e) => e instanceof HttpError && e.status === 401 && e.code === "AccessDenied",
    );
  }
});

test("authenticate rejects a non-JWT, non-bootstrap token", async () => {
  await assert.rejects(
    authenticate({ headers: { authorization: "Bearer nope" } }, { verifier: async () => ({}), allowBootstrap: true, bootstrapToken: "x".repeat(20) }),
    (e) => e.status === 401 && e.code === "InvalidToken",
  );
});

test("authenticate never accepts a short or unset bootstrap token", async () => {
  for (const bootstrapToken of [undefined, "short"]) {
    await assert.rejects(
      authenticate(
        { headers: { authorization: `Bearer ${bootstrapToken}` } },
        { verifier: async () => ({}), allowBootstrap: true, bootstrapToken },
      ),
      (e) => e.status === 401,
    );
  }
});

test("authenticate accepts the bootstrap token only when allowed", async () => {
  const bootstrapToken = "b".repeat(24);
  const req = { headers: { authorization: `Bearer ${bootstrapToken}` } };
  assert.deepEqual(await authenticate(req, { verifier: async () => ({}), allowBootstrap: true, bootstrapToken }), { kind: "bootstrap" });
  await assert.rejects(authenticate(req, { verifier: async () => ({}), allowBootstrap: false, bootstrapToken }), (e) => e.status === 401);
});

test("authenticate passes JWT-shaped tokens to the verifier and keeps the tenant hint", async () => {
  const req = { headers: { authorization: "Bearer a.b.c", "x-cumulus-tenant": "t1" } };
  const p = await authenticate(req, { verifier: async () => ({ cid: "c", purposes: [], sub: "s" }) });
  assert.equal(p.kind, "user");
  assert.equal(p.hintedTenant, "t1");
  assert.equal(p.sub, "s");
});

test("requirePurpose enforces principal kind, purpose presence, grant and action", () => {
  const user = { kind: "user", purposes: ["drive.read"] };
  assert.throws(() => requirePurpose({ kind: "bootstrap" }, "drive.read", "object.get"), (e) => e.status === 403);
  assert.throws(() => requirePurpose(null, "drive.read", "object.get"), (e) => e.status === 403);
  assert.throws(() => requirePurpose(user, "", "object.get"), (e) => e.code === "PurposeRequired");
  assert.throws(() => requirePurpose(user, "drive.write", "object.put"), (e) => e.message.includes("not granted"));
  assert.throws(() => requirePurpose(user, "drive.read", "object.put"), (e) => e.message.includes("does not allow"));
  assert.doesNotThrow(() => requirePurpose(user, "drive.read", "object.get"));
  const proto = { kind: "user", purposes: ["__proto__", "constructor"] };
  assert.throws(() => requirePurpose(proto, "constructor", "object.get"), (e) => e.status === 403);
  assert.ok(Object.isFrozen(PURPOSE_ACTIONS));
});
