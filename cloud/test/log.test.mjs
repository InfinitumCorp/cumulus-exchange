import assert from "node:assert/strict";
import { test } from "node:test";
import { log } from "../src/log.mjs";

function capture(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(line);
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return JSON.parse(lines[0]);
}

test("sensitive fields are dropped whatever their case or separator", () => {
  const out = capture(() =>
    log("info", "req", {
      Authorization: "Bearer x",
      access_token: "a",
      clientSecret: "b",
      "api-key": "c",
      password: "d",
      cookie: "e",
      path: "/files",
    }),
  );
  assert.equal(out.path, "/files");
  for (const key of ["Authorization", "access_token", "clientSecret", "api-key", "password", "cookie"]) {
    assert.equal(key in out, false, key);
  }
});

test("nested objects are scrubbed and long strings truncated", () => {
  const out = capture(() => log("info", "req", { headers: { authorization: "x", accept: "*/*" }, big: "a".repeat(600) }));
  assert.deepEqual(out.headers, { accept: "*/*" });
  assert.equal(out.big.length, 501);
});

test("names that merely contain token but do not end in it are kept", () => {
  const out = capture(() => log("info", "req", { tokenCount: 3, status: 200 }));
  assert.equal(out.tokenCount, 3);
  assert.equal(out.status, 200);
});

test("caller fields cannot overwrite the reserved log keys", () => {
  const out = capture(() => log("info", "real", { level: "debug", msg: "spoof", service: "x", ts: "t", extra: 1 }));
  assert.equal(out.level, "info");
  assert.equal(out.msg, "real");
  assert.equal(out.service, "cumulus-cloud");
  assert.notEqual(out.ts, "t");
  assert.equal(out.extra, 1);
});

test("null-prototype objects are scrubbed like plain objects", () => {
  const headers = Object.assign(Object.create(null), { authorization: "x", accept: "*/*" });
  const out = capture(() => log("info", "req", { headers }));
  assert.deepEqual(out.headers, { accept: "*/*" });
});

test("unserializable fields do not throw out of the logger", () => {
  const circular = {};
  circular.self = circular;
  for (const fields of [{ toJSON() { throw new Error("x"); } }]) {
    const out = capture(() => log("info", "req", fields));
    assert.equal(out.msg, "req");
    assert.equal(out.fieldsDropped, true);
  }
});

test("credentials nested beyond the scrub depth cap are not logged", () => {
  const out = capture(() => log("info", "deep", { a: { b: { c: { d: { password: "hunter2", ok: 1 } } } } }));
  assert.ok(!JSON.stringify(out).includes("hunter2"));
  assert.equal(out.a.b.c.d, "[truncated]");
});

test("circular references are cut at the depth cap instead of dropping the whole line's fields", () => {
  const circular = { id: 1 };
  circular.self = circular;
  const out = capture(() => log("info", "req", { circular, kept: "yes" }));
  assert.equal(out.kept, "yes");
  assert.equal(out.fieldsDropped, undefined);
});

test("class instances are scrubbed and self-serialising values are kept", () => {
  class Session {
    constructor() {
      this.user = "u1";
      this.accessToken = "secret-value";
    }
  }
  const at = new Date(0);
  const out = capture(() => log("info", "req", { session: new Session(), at }));
  assert.deepEqual(out.session, { user: "u1" });
  assert.equal(out.at, at.toISOString());
});

test("Error fields keep name and message but drop stack and custom fields", () => {
  const err = new TypeError("boom");
  err.token = "secret-value";
  const out = capture(() => log("info", "req", { err }));
  assert.deepEqual(out.err, { name: "TypeError", message: "boom" });
});

test("output of a custom toJSON is scrubbed, not emitted raw", () => {
  const handle = { toJSON: () => ({ id: "h1", accessToken: "secret-value" }) };
  const out = capture(() => log("info", "req", { handle }));
  assert.deepEqual(out.handle, { id: "h1" });
});

test("private keys, credentials, jwt and session ids are dropped", () => {
  const out = capture(() =>
    log("info", "req", { private_key: "k", signingPrivateKey: "k", credentials: { u: "x" }, jwt: "j", sessionId: "s", kept: "yes" }),
  );
  assert.deepEqual(Object.keys(out).filter((k) => !["ts", "level", "msg", "service"].includes(k)), ["kept"]);
});

test("proxy-authorization, passphrase, passwd and cookie-suffixed fields are dropped", () => {
  const out = capture(() =>
    log("info", "req", { "Proxy-Authorization": "a", passphrase: "p", db_passwd: "x", "x-session-cookie": "c", kept: "yes" }),
  );
  assert.deepEqual(Object.keys(out).filter((k) => !["ts", "level", "msg", "service"].includes(k)), ["kept"]);
});

test("secret-key and access-key suffixed fields are dropped", () => {
  const out = capture(() => log("info", "req", { secret_key: "s", aws_access_key: "a", "x-secret-key": "k", kept: "yes" }));
  assert.deepEqual(Object.keys(out).filter((k) => !["ts", "level", "msg", "service"].includes(k)), ["kept"]);
});

test("bare auth, pwd and bearer fields are dropped", () => {
  const out = capture(() => log("info", "req", { auth: "a", Pwd: "p", bearer: "b", author: "kept" }));
  assert.deepEqual(Object.keys(out).filter((k) => !["ts", "level", "msg", "service"].includes(k)), ["author"]);
});

test("passwords embedded in URL userinfo are masked in string values", () => {
  const out = capture(() => log("info", "req", { dsn: "postgres://app:s3cr3t@db:5432/x", note: "see https://example.com/a" }));
  assert.equal(out.dsn, "postgres://app:[redacted]@db:5432/x");
  assert.equal(out.note, "see https://example.com/a");
});

test("passwords embedded in URL userinfo are masked in the message itself", () => {
  const out = capture(() => log("info", "connect failed postgres://app:s3cr3t@db:5432/x"));
  assert.equal(out.msg, "connect failed postgres://app:[redacted]@db:5432/x");
});

test("bearer tokens and key=value secrets in text are masked", () => {
  const out = capture(() =>
    log("info", "GET /x?access_token=abc123&ok=1 failed", { hdr: "Bearer abcdef123456", dsn: "host=db password=hunter2 user=app" }),
  );
  assert.equal(out.msg, "GET /x?access_token=[redacted]&ok=1 failed");
  assert.equal(out.hdr, "Bearer [redacted]");
  assert.equal(out.dsn, "host=db password=[redacted] user=app");
});

test("URL userinfo passwords containing @ are fully masked", () => {
  const out = capture(() => log("info", "connect postgres://app:p@ss@db:5432/x failed", { dsn: "postgres://app:p@ss@db/x" }));
  assert.equal(out.msg, "connect postgres://app:[redacted]@db:5432/x failed");
  assert.equal(out.dsn, "postgres://app:[redacted]@db/x");
});

test("quoted key=value secrets containing spaces are fully masked", () => {
  const out = capture(() => log("info", "x", { dsn: `host=db password='my pass word' user=app`, env: 'TOKEN="a b c" ok=1' }));
  assert.equal(out.dsn, "host=db password=[redacted] user=app");
  assert.equal(out.env, "TOKEN=[redacted] ok=1");
});

test("secrets in stringified JSON text are masked", () => {
  const out = capture(() => log("info", "x", { body: '{"user":"a","password":"p \\"w\\" d","api_key": "k"}' }));
  assert.equal(out.body, '{"user":"a","password":"[redacted]","api_key": "[redacted]"}');
});

test("Basic auth credentials in text are masked", () => {
  const out = capture(() => log("info", "x", { hdr: "Authorization: Basic dXNlcjpwYXNzd29yZA==" }));
  assert.equal(out.hdr, "Authorization: [redacted]");
});

test("bare JWTs in text are masked", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl";
  const out = capture(() => log("info", `verify failed for ${jwt}`, { note: `t=${jwt}` }));
  assert.equal(out.msg, "verify failed for [redacted-jwt]");
  assert.equal(out.note, "t=[redacted-jwt]");
});

test("Cookie and Set-Cookie header text is masked", () => {
  const out = capture(() => log("info", "x", { hdr: "Cookie: sid=abc123; theme=dark", res: "Set-Cookie: sid=abc123; HttpOnly" }));
  assert.equal(out.hdr, "Cookie: [redacted]");
  assert.equal(out.res, "Set-Cookie: [redacted]");
});

test("Authorization and API-key header text is masked regardless of scheme", () => {
  const out = capture(() => log("info", "x", { a: "Authorization: Basic dXNlcjpwYXNzd29yZA==", b: "authorization: rawtoken123", c: "X-Api-Key: k-123 ok", d: "Proxy-Authorization: Bearer abcdefghij" }));
  assert.equal(out.a, "Authorization: [redacted]");
  assert.equal(out.b, "authorization: [redacted]");
  assert.equal(out.c, "X-Api-Key: [redacted]");
  assert.equal(out.d, "Proxy-Authorization: [redacted]");
});

test("authorization, cookie and private-key fields in stringified JSON are masked", () => {
  const out = capture(() => log("info", "x", { body: '{"Authorization":"Bearer abc","set-cookie":"sid=1","private_key":"-----BEGIN","ok":"yes"}' }));
  assert.equal(out.body, '{"Authorization":"[redacted]","set-cookie":"[redacted]","private_key":"[redacted]","ok":"yes"}');
});

test("PEM private key blocks in text are masked, including truncated ones", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\nabc=\n-----END PRIVATE KEY-----";
  const out = capture(() => log("info", `bad key ${pem} after`, { cut: "k: -----BEGIN RSA PRIVATE KEY-----\nMIIE" }));
  assert.equal(out.msg, "bad key [redacted-private-key] after");
  assert.equal(out.cut, "k: [redacted-private-key]");
});

test("auth, jwt and sessionId fields in stringified JSON are masked", () => {
  const out = capture(() => log("info", "x", { body: '{"auth":"abc","jwt":"def","sessionId":"s1","author":"bob"}' }));
  assert.equal(out.body, '{"auth":"[redacted]","jwt":"[redacted]","sessionId":"[redacted]","author":"bob"}');
});

test("numeric values of sensitive fields in stringified JSON are masked", () => {
  const out = capture(() => log("info", "x", { body: '{"pin_token":123456,"password": 9876,"count":5}' }));
  assert.equal(out.body, '{"pin_token":"[redacted]","password": "[redacted]","count":5}');
});

test("secret_key, access_key and bearer fields/pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { body: '{"secret_key":"abc","accessKey":"def","bearer":"ghi","ok":"yes"}', kv: "access_key=AKIA123 secret_key=zzz" }));
  assert.equal(out.body, '{"secret_key":"[redacted]","accessKey":"[redacted]","bearer":"[redacted]","ok":"yes"}');
  assert.equal(out.kv, "access_key=[redacted] secret_key=[redacted]");
});

test("colon-style password/passphrase pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { a: "login failed password: hunter2 for bob", b: "Passphrase: 'two words' end", c: "password policy: strong" }));
  assert.equal(out.a, "login failed password: [redacted] for bob");
  assert.equal(out.b, "Passphrase: [redacted] end");
  assert.equal(out.c, "password policy: strong");
});

test("pw= and passphrase= pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { kv: "pw=hunter2 passphrase=abc&ok=1 pwn=keep" }));
  assert.equal(out.kv, "pw=[redacted] passphrase=[redacted]&ok=1 pwn=keep");
});

test("pw field is dropped like pwd/password", () => {
  const out = capture(() => log("info", "x", { pw: "hunter2", user: "bob" }));
  assert.equal("pw" in out, false);
  assert.equal(out.user, "bob");
});

test("fields ending in pw/pwd are dropped", () => {
  const out = capture(() => log("info", "x", { db_pw: "a", adminPwd: "b", dbPW: "c", ok: 1 }));
  assert.deepEqual(Object.keys(out).filter((k) => ["db_pw", "adminPwd", "dbPW"].includes(k)), []);
  assert.equal(out.ok, 1);
});

test("a non-string msg is scrubbed rather than logged raw", () => {
  const out = capture(() => log("info", { password: "hunter2", note: "postgres://u:pw@h/db" }));
  assert.equal("password" in out.msg, false);
  assert.equal(out.msg.note, "postgres://u:[redacted]@h/db");
});

test("fields ending in credentials/jwt/sessionid/bearer are dropped", () => {
  const out = capture(() => log("info", "x", { dbCredentials: "a", id_jwt: "b", x_session_id: "c", authBearer: "d", ok: 1 }));
  assert.deepEqual(Object.keys(out).filter((k) => ["dbCredentials", "id_jwt", "x_session_id", "authBearer"].includes(k)), []);
  assert.equal(out.ok, 1);
});

test("presigned URL signatures in text are masked", () => {
  const out = capture(() => log("info", "x", { url: "https://b.s3.amazonaws.com/k?X-Amz-Expires=60&X-Amz-Signature=abcdef0123&ok=1" }));
  assert.equal(out.url, "https://b.s3.amazonaws.com/k?X-Amz-Expires=60&X-Amz-Signature=[redacted]&ok=1");
});

test("presigned URL X-Amz-Credential in text is masked", () => {
  const out = capture(() => log("info", "x", { url: "https://b.s3.amazonaws.com/k?X-Amz-Credential=AKIAEXAMPLE%2F20261220%2Fus-east-1%2Fs3%2Faws4_request&ok=1" }));
  assert.equal(out.url, "https://b.s3.amazonaws.com/k?X-Amz-Credential=[redacted]&ok=1");
});

test("authorization=, jwt= and session_id= pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { url: "https://h/p?Authorization=Bearer%20abcdefghi&jwt=abc.def&session_id=zzz&ok=1" }));
  assert.equal(out.url, "https://h/p?Authorization=[redacted]&jwt=[redacted]&session_id=[redacted]&ok=1");
});

test("cookie=, private_key= and bearer= pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { url: "https://h/p?cookie=abc123&private_key=MIIE&bearer=xyz&ok=1" }));
  assert.equal(out.url, "https://h/p?cookie=[redacted]&private_key=[redacted]&bearer=[redacted]&ok=1");
});

test("auth= pairs in text are masked but author= is not", () => {
  const out = capture(() => log("info", "x", { url: "https://h/p?auth=abc123&oauth=zzz&author=bob" }));
  assert.equal(out.url, "https://h/p?auth=[redacted]&oauth=[redacted]&author=bob");
});

test("colon-style secret/token/api_key pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { t: "client_secret: s2 api_key: k1 token: abc123 note: ok" }));
  assert.equal(out.t, "client_secret: [redacted] api_key: [redacted] token: [redacted] note: ok");
});

test("colon-style pairs without a space after the colon are masked", () => {
  const out = capture(() => log("info", "x", { t: "password:hunter2 api_key:k1 note:ok" }));
  assert.equal(out.t, "password:[redacted] api_key:[redacted] note:ok");
});

test("colon-style session_id/jwt/auth pairs in text are masked but author: is not", () => {
  const out = capture(() => log("info", "x", { t: "session_id: abc jwt:xyz auth: q author: bob" }));
  assert.equal(out.t, "session_id: [redacted] jwt:[redacted] auth: [redacted] author: bob");
});

test("colon-style pw/signature/bearer pairs in text are masked", () => {
  const out = capture(() => log("info", "x", { t: "pw: p1 signature:abc bearer: tok note: ok" }));
  assert.equal(out.t, "pw: [redacted] signature:[redacted] bearer: [redacted] note: ok");
});

test("single-quoted (repr-style) secret keys in text are masked", () => {
  const out = capture(() => log("info", "x", { t: "{'password': 'hunter2', 'ok': 1}" }));
  assert.equal(out.t, `{'password': "[redacted]", 'ok': 1}`);
});

test("signature fields are dropped like other credential keys", () => {
  const out = capture(() => log("info", "x", { signature: "abc", x_amz_signature: "def", ok: 1 }));
  assert.equal(out.signature, undefined);
  assert.equal(out.x_amz_signature, undefined);
  assert.equal(out.ok, 1);
});

test("quoted signature/pw keys in JSON-looking text are masked", () => {
  const out = capture(() => log("info", "x", { t: '{"signature": "abc", "pw": "p1", "ok": 1}' }));
  assert.equal(out.t, '{"signature": "[redacted]", "pw": "[redacted]", "ok": 1}');
});

test("URL passwords containing a slash are masked; host:port URLs are left alone", () => {
  const out = capture(() => log("info", "x", { a: "postgres://u:pa/ss@host/db", b: "http://host:8080/a@b", c: "postgres://u:p@ss@host/db" }));
  assert.equal(out.a, "postgres://u:[redacted]@host/db");
  assert.equal(out.b, "http://host:8080/a@b");
  assert.equal(out.c, "postgres://u:[redacted]@host/db");
});

test("quoted secret keys with null/boolean/array/flat-object values in JSON-looking text are masked", () => {
  const out = capture(() => log("info", "x", { t: '{"password":null,"token":true,"secret":["a","b"],"auth":{"k":1},"ok":null}' }));
  assert.equal(out.t, '{"password":"[redacted]","token":"[redacted]","secret":"[redacted]","auth":"[redacted]","ok":null}');
});

test("quoted secret keys with deeply nested object/array values are fully masked", () => {
  const out = capture(() => log("info", "x", { t: '{"auth":{"k":{"a":"S1"}},"secret":[["S2"],{"b":"]"}],"ok":1}' }));
  assert.equal(out.t, '{"auth":"[redacted]","secret":"[redacted]","ok":1}');
});

test("truncated/unterminated values of quoted secret keys are masked to the end", () => {
  const a = capture(() => log("info", "x", { t: '{"ok":1,"auth":{"k":{"a":"S1"' }));
  assert.equal(a.t, '{"ok":1,"auth":"[redacted]"');
  const b = capture(() => log("info", "x", { t: '{"password":"abc' }));
  assert.equal(b.t, '{"password":"[redacted]"');
});

test("double-encoded JSON (escaped quotes) secret values are masked", () => {
  const out = capture(() => log("info", "x", { t: JSON.stringify(JSON.stringify({ password: "hunter2", a: 1, token: "abc" })) }));
  assert.ok(!out.t.includes("hunter2") && !out.t.includes("abc"));
  assert.ok(out.t.includes("a"));
});

test("plural and qualified secret field names are dropped", () => {
  const out = capture(() => log("info", "x", { secrets: { a: 1 }, tokens: ["a"], passwords: "x", cookies: "x", tokenValue: "x", authHeader: "x", privateKeyPem: "x", dek: "x", status: 1, keys: 2, address: "a" }));
  for (const k of ["secrets", "tokens", "passwords", "cookies", "tokenValue", "authHeader", "privateKeyPem", "dek"]) assert.equal(out[k], undefined, k);
  assert.equal(out.status, 1);
  assert.equal(out.keys, 2);
  assert.equal(out.address, "a");
});

test("an overlong msg is masked and truncated like field strings", () => {
  const out = capture(() => log("info", `password=hunter2 ${"a".repeat(600)}`));
  assert.ok(out.msg.startsWith("password=[redacted] a"));
  assert.ok(!out.msg.includes("hunter2"));
  assert.ok(out.msg.length <= 501);
});

test("a BigInt field is kept as a string instead of dropping the whole line's fields", () => {
  const out = capture(() => log("info", "x", { size: 12345678901234567890n, status: 200 }));
  assert.equal(out.size, "12345678901234567890");
  assert.equal(out.status, 200);
  assert.equal(out.fieldsDropped, undefined);
});

test("Map and Set fields are logged as data, with sensitive Map keys dropped", () => {
  const out = capture(() => log("info", "m", { m: new Map([["a", 1], ["token", "t0k"]]), s: new Set([1, 2]) }));
  assert.deepEqual(out.m, { a: 1 });
  assert.deepEqual(out.s, [1, 2]);
});

test("a msg whose serialisation throws does not throw out of the logger", () => {
  const bad = { toJSON() { throw new Error("boom"); } };
  const out = capture(() => log("info", bad, { status: 1 }));
  assert.equal(out.msg, "[unloggable msg]");
  assert.equal(out.status, 1);
});

test("binary fields are logged by size instead of one entry per byte", () => {
  const out = capture(() => log("info", "b", { buf: Buffer.alloc(100000), u8: new Uint8Array(3), ab: new ArrayBuffer(5) }));
  assert.equal(out.buf, "[binary 100000 bytes]");
  assert.equal(out.u8, "[binary 3 bytes]");
  assert.equal(out.ab, "[binary 5 bytes]");
});

test("a very long array field is capped instead of producing a huge line", () => {
  const out = capture(() => log("info", "a", { ids: Array.from({ length: 5000 }, (_, i) => i), few: [1, 2] }));
  assert.equal(out.ids.length, 101);
  assert.equal(out.ids[100], "[4900 more items]");
  assert.deepEqual(out.few, [1, 2]);
});

test("an object with very many keys is capped instead of producing a huge line", () => {
  const big = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
  const out = capture(() => log("info", "o", { big, small: { a: 1 } }));
  assert.equal(Object.keys(out.big).length, 101);
  assert.ok(out.big["[truncated]"].startsWith("4900 more keys"));
  assert.deepEqual(out.small, { a: 1 });
});
