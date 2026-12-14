import assert from "node:assert/strict";
import { test } from "node:test";
import { PARITY_READ_OPS as NODE_READ_OPS } from "../src/parity.mjs";
import { PARITY_READ_OPS, ParityError, hashSharePassword, isShareId, parseParity, parseShareOptions, sharePasswordLimiter, sharePasswordMatches, uploadMeta, viewFilter } from "../supabase/functions/drive/parity.ts";

// A plain getter, so values a real Headers object would refuse still reach the parser.
const headers = (entries) => {
  const lower = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower[name.toLowerCase()] ?? null };
};

test("list views map to PostgREST filters, and unknown views show active files", () => {
  assert.equal(viewFilter(null), "&trashed_at=is.null");
  assert.equal(viewFilter("active"), "&trashed_at=is.null");
  assert.equal(viewFilter("trash"), "&trashed_at=not.is.null");
  assert.equal(viewFilter("starred"), "&trashed_at=is.null&starred=is.true");
  assert.equal(viewFilter("photos"), "&trashed_at=is.null&or=(preview_class.eq.image,content_type.like.image/*)");
  assert.equal(viewFilter("&select=*"), "&trashed_at=is.null");
});

test("upload metadata keeps well-formed values and drops the rest", () => {
  assert.deepEqual(uploadMeta(headers({})), { contentType: "application/octet-stream", previewClass: null, sealedName: null, keepVersion: false });
  assert.deepEqual(
    uploadMeta(headers({ "content-type": "Image/PNG; charset=binary", "x-cumulus-preview-class": "image", "x-cumulus-sealed-name": "v1:abc_DEF-123==", "x-cumulus-keep-version": "1" })),
    { contentType: "image/png", previewClass: "image", sealedName: "v1:abc_DEF-123==", keepVersion: true },
  );
  const bad = uploadMeta(headers({ "content-type": "text/html\r\nx: y", "x-cumulus-preview-class": "exe", "x-cumulus-sealed-name": "<script>" }));
  assert.deepEqual(bad, { contentType: "application/octet-stream", previewClass: null, sealedName: null, keepVersion: false });
  assert.equal(uploadMeta(headers({ "x-cumulus-sealed-name": "a".repeat(2049) })).sealedName, null);
});

test("parity calls are validated before anything touches the database", () => {
  const q = (s) => new URLSearchParams(s);
  assert.deepEqual(parseParity("GET", q("op=activity"), null), { op: "activity" });
  assert.deepEqual(parseParity("GET", q("op=security"), null), { op: "security" });
  assert.throws(() => parseParity("GET", q("op=trash"), null), ParityError);
  assert.deepEqual(parseParity("GET", q("op=versions&bucket=drive&key=a.txt"), null), { op: "versions", bucket: "drive", key: "a.txt" });
  assert.deepEqual(parseParity("GET", q("op=shared"), null), { op: "shared" });
  assert.deepEqual(parseParity("GET", q("op=grants"), null), { op: "grants" });
  assert.deepEqual(parseParity("POST", q(""), { op: "star", bucket: "drive", key: "a.txt", starred: 1 }), { op: "star", bucket: "drive", key: "a.txt", starred: true });
  assert.deepEqual(parseParity("POST", q(""), { op: "star", bucket: "drive", key: "a.txt", starred: 0 }), { op: "star", bucket: "drive", key: "a.txt", starred: false });
  assert.deepEqual(parseParity("POST", q(""), { op: "trash", bucket: "drive", key: "a.txt" }), { op: "trash", bucket: "drive", key: "a.txt" });
  assert.deepEqual(parseParity("POST", q(""), { op: "restore", bucket: "drive", key: "a.txt" }), { op: "restore", bucket: "drive", key: "a.txt" });
  assert.deepEqual(parseParity("POST", q(""), { op: "invite", bucket: "drive", key: "a.txt", cid: "cid_11111111-2222-4333-8444-555555555555", role: "viewer" }), {
    op: "invite",
    bucket: "drive",
    key: "a.txt",
    cid: "cid_11111111-2222-4333-8444-555555555555",
    role: "viewer",
  });
  assert.throws(() => parseParity("POST", q(""), { op: "invite", key: "a.txt", cid: "CID_BAD", role: "viewer" }), (error) => error instanceof ParityError && error.code === "InvalidCid");
  assert.deepEqual(parseParity("POST", q(""), { op: "star", bucket: 5, key: null }), { op: "star", bucket: "", key: "", starred: false });
  assert.deepEqual(parseParity("POST", q(""), { op: "restore-version", bucket: "drive", key: "a.txt", versionId: "ver_0123456789abcdef" }), {
    op: "restore-version",
    bucket: "drive",
    key: "a.txt",
    versionId: "ver_0123456789abcdef",
  });
  assert.throws(() => parseParity("POST", q(""), { op: "restore-version" }), (error) => error instanceof ParityError && error.status === 400);
  assert.throws(() => parseParity("POST", q(""), null), ParityError);
  assert.deepEqual(parseParity("POST", q(""), { op: "grants" }), { op: "grants" });
  assert.deepEqual(parseParity("POST", q(""), { op: "revoke-invite", id: "gr_0123456789abcdef" }), { op: "revoke-invite", id: "gr_0123456789abcdef" });
  assert.throws(() => parseParity("POST", q(""), { op: "revoke-invite", id: "gr_1&tenant_id=neq.x" }), (error) => error instanceof ParityError && error.code === "NoSuchGrant");
  assert.throws(() => parseParity("GET", q("op=revoke-invite"), null), ParityError);
});

test("share passwords match only the same secret", async () => {
  const stored = await hashSharePassword("share-secret");
  assert.equal(stored.startsWith("pbkdf2$"), true);
  assert.equal(stored.includes("share-secret"), false);
  assert.equal(await sharePasswordMatches("share-secret", stored), true);
  assert.equal(await sharePasswordMatches("wrong-secret", stored), false);
  assert.equal(await sharePasswordMatches("", stored), false);
});

test("share options follow the Node server: bad passwords and limits are refused, never dropped or coerced", () => {
  assert.deepEqual(parseShareOptions({ ttlSeconds: 60 }), { ttlSeconds: 60, password: null, maxDownloads: null });
  assert.deepEqual(parseShareOptions({ ttlSeconds: 900, password: "", maxDownloads: null }), { ttlSeconds: 900, password: null, maxDownloads: null });
  assert.deepEqual(parseShareOptions({ ttlSeconds: 1, password: "abcd", maxDownloads: 10000 }), { ttlSeconds: 1, password: "abcd", maxDownloads: 10000 });
  const code = (body) => {
    try {
      parseShareOptions(body);
    } catch (error) {
      assert.ok(error instanceof ParityError);
      return `${error.status} ${error.code}`;
    }
    return "ok";
  };
  for (const ttlSeconds of [undefined, 0, 901, 1.5, "60", null]) assert.equal(code({ ttlSeconds }), "400 InvalidTtl", String(ttlSeconds));
  // A non-string password used to be dropped, handing out an unprotected link.
  for (const password of [1234, true, ["abcd"], { p: "abcd" }, "abc", "a".repeat(129)]) {
    assert.equal(code({ ttlSeconds: 60, password }), "400 InvalidPassword", JSON.stringify(password));
  }
  for (const maxDownloads of [0, 10001, 1.5, "5", true, []]) {
    assert.equal(code({ ttlSeconds: 60, maxDownloads }), "400 InvalidLimit", JSON.stringify(maxDownloads));
  }
});

test("wrong share-password guesses lock a link for the window, like the Node servers", () => {
  const limiter = sharePasswordLimiter(3, 1000, 2);
  const locked = (id, at) => {
    try {
      limiter.check(id, at);
      return false;
    } catch (error) {
      assert.ok(error instanceof ParityError);
      assert.equal(error.status, 429);
      assert.equal(error.code, "TooManyAttempts");
      return true;
    }
  };
  // Asking without a password does not count.
  for (let i = 0; i < 5; i += 1) limiter.failed("shr_a", "", 0);
  assert.equal(locked("shr_a", 0), false);
  limiter.failed("shr_a", "x1", 0);
  limiter.failed("shr_a", "x2", 10);
  assert.equal(locked("shr_a", 20), false);
  limiter.failed("shr_a", "x3", 20);
  assert.equal(locked("shr_a", 30), true);
  assert.equal(locked("shr_b", 30), false, "other links are not affected");
  // The window ends, and a fresh one starts with the next wrong guess.
  assert.equal(locked("shr_a", 1000), false);
  limiter.failed("shr_a", "x4", 1000);
  assert.equal(locked("shr_a", 1001), false);
  // A right password clears the count.
  limiter.failed("shr_a", "x5", 1002);
  limiter.succeeded("shr_a");
  limiter.failed("shr_a", "x6", 1003);
  limiter.failed("shr_a", "x7", 1004);
  assert.equal(locked("shr_a", 1005), false);
  // A full table drops expired entries before adding one.
  limiter.failed("shr_b", "y", 0);
  assert.equal(limiter.size, 2);
  limiter.failed("shr_c", "z", 5000);
  assert.equal(limiter.size, 1);
});

test("a burst of parallel password guesses cannot pass the lock: begin() counts before the slow hash check", () => {
  const limiter = sharePasswordLimiter(3, 1000, 10);
  // Every guess of the burst reaches begin() before any hash comparison has finished.
  const outcomes = [];
  for (let i = 0; i < 6; i += 1) {
    try {
      limiter.begin("shr_burst", `guess${i}`, 0);
      outcomes.push("checked");
    } catch (error) {
      assert.ok(error instanceof ParityError);
      outcomes.push(error.status);
    }
  }
  assert.deepEqual(outcomes, ["checked", "checked", "checked", 429, 429, 429]);
  // Asking without a password is let through and not counted (that is how a viewer learns one is needed).
  const fresh = sharePasswordLimiter(3, 1000, 10);
  for (let i = 0; i < 5; i += 1) fresh.begin("shr_ask", "", 0);
  fresh.begin("shr_ask", "right", 0);
  // The right password clears the count begin() charged.
  fresh.succeeded("shr_ask");
  assert.equal(fresh.size, 0);
});

test("the Edge Function grants each purpose the same actions as the Node server", async () => {
  const { PURPOSE_ACTIONS: node } = await import("../src/auth.mjs");
  const { PURPOSE_ACTIONS: fn, purposeAllows } = await import("../supabase/functions/drive/parity.ts");
  assert.deepEqual(fn, node);
  for (const [purpose, actions] of Object.entries(node)) {
    for (const action of actions) assert.equal(purposeAllows(purpose, action), true, `${purpose} ${action}`);
  }
  assert.equal(purposeAllows("drive.write", "object.get"), true);
  assert.equal(purposeAllows("drive.write", "object.list"), true);
  assert.equal(purposeAllows("drive.read", "object.put"), false);
  assert.equal(purposeAllows("drive.read", "share.create"), false);
  for (const odd of ["__proto__", "constructor", "toString", "", null, undefined, ["drive.read"]]) {
    assert.equal(purposeAllows(odd, "object.get"), false, String(odd));
  }
});

test("share revoke only looks up ids shaped like the shares both servers mint", () => {
  for (const ok of ["shr_0123456789abcdef", "shr_a", "shr_AbC-_9"]) assert.equal(isShareId(ok), true, ok);
  for (const bad of ["", "shr_", "obj_0123", "shr_a,b", "shr_a&tenant_id=eq.x", "shr_a b", `shr_${"a".repeat(65)}`, null, 7, ["shr_a"]]) {
    assert.equal(isShareId(bad), false, String(bad));
  }
});

test("the Node server reads upload metadata headers exactly as the Edge Function does", async () => {
  const { uploadMeta: node } = await import("../src/parity.mjs");
  const cases = [
    {},
    { "content-type": "Image/PNG; charset=binary", "x-cumulus-preview-class": "image", "x-cumulus-sealed-name": "v1:abc_DEF-123==", "x-cumulus-keep-version": "1" },
    { "content-type": "text/html\r\nx: y", "x-cumulus-preview-class": "exe", "x-cumulus-sealed-name": "<script>" },
    { "x-cumulus-sealed-name": "a".repeat(2049) },
    { "x-cumulus-preview-class": " PDF ", "x-cumulus-keep-version": "TRUE" },
    { "x-cumulus-keep-version": "yes", "content-type": `a/${"b".repeat(80)}` },
    { "x-cumulus-preview-class": "__proto__", "content-type": "" },
  ];
  for (const entry of cases) {
    // Node's IncomingMessage headers are a plain object with lower-case names.
    const plain = Object.fromEntries(Object.entries(entry).map(([k, v]) => [k.toLowerCase(), v]));
    assert.deepEqual(node(plain), uploadMeta(headers(entry)), JSON.stringify(entry));
  }
  // A repeated header arrives as an array on Node: the first value is read.
  assert.equal(node({ "x-cumulus-preview-class": ["image", "pdf"] }).previewClass, "image");
});

test("GET reads the same operations as the Node server and refuses every operation that writes", () => {
  assert.deepEqual([...PARITY_READ_OPS].sort(), [...NODE_READ_OPS].sort());
  for (const op of ["star", "trash", "restore", "restore-version", "invite", "revoke-invite", ""]) {
    const query = new URLSearchParams({ op, bucket: "drive", key: "a.txt", starred: "1", cid: "cid_bob", role: "viewer", id: "gr_0123456789abcdef" });
    assert.throws(() => parseParity("GET", query, null), (error) => error instanceof ParityError && error.status === 405, op);
  }
});
