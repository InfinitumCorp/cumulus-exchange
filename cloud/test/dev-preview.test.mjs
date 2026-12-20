import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDevPreview } from "../src/dev-preview.mjs";
import { readFile } from "node:fs/promises";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

test("dev preview session can store a file and production has no dev-session route", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-dev-"));
  const preview = await createDevPreview(dir);
  const { server, port } = await listen((req, res) => preview.middleware(req, res, () => {
    res.writeHead(418);
    res.end();
  }));
  try {
    const session = await request(port, "GET", "/api/drive/dev-session");
    assert.equal(session.status, 200);
    const { token } = JSON.parse(session.body.toString("utf8"));
    const put = await request(
      port,
      "PUT",
      "/api/drive/v1/objects/drive/hello.txt",
      {
        authorization: `Bearer ${token}`,
        "x-cumulus-purpose": "drive.write",
        "content-type": "text/plain",
      },
      Buffer.from("stored-in-drive"),
    );
    assert.equal(put.status, 200, put.body.toString("utf8"));
    const got = await request(port, "GET", "/api/drive/v1/objects/drive/hello.txt", {
      authorization: `Bearer ${token}`,
      "x-cumulus-purpose": "drive.read",
    });
    assert.equal(got.status, 200);
    assert.equal(got.body.toString("utf8"), "stored-in-drive");
    const missing = await request(port, "GET", "/v1/dev-session");
    assert.equal(missing.status, 418);
    // The console's own Drive routes fall through to the app (the 418 fallback above), not the Node plane.
    for (const route of ["/api/drive/objects?view=recent", "/api/drive/ops", "/api/drive/objects/abc/shares", "/api/drive/shares/s1", "/api/drive/shared", "/api/drive/v1x", "/api/drive/dev-sessionx"]) {
      assert.equal((await request(port, "GET", route)).status, 418, route);
    }
    // No Cumulus ID token beside the preview, so the console falls back to dev-session.
    assert.equal((await request(port, "GET", "/api/drive/cid-token")).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await preview.close();
  }
  const main = await readFile(new URL("../src/main.mjs", import.meta.url), "utf8");
  assert.equal(main.includes("dev-preview"), false);
  assert.equal(main.includes("CUMULUS_DEV_MINT"), false);
});

test("dev preview reuses its saved secrets on restart so stored files stay readable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-dev-"));
  let first = await createDevPreview(dir);
  const saved1 = await readFile(path.join(dir, "dev-secrets.json"), "utf8");
  const headers = (token, purpose) => ({ authorization: `Bearer ${token}`, "x-cumulus-purpose": purpose });
  const serve = (preview) => listen((req, res) => preview.middleware(req, res, () => { res.writeHead(418); res.end(); }));
  let h = await serve(first);
  try {
    const { token } = JSON.parse((await request(h.port, "GET", "/api/drive/dev-session")).body.toString("utf8"));
    const put = await request(h.port, "PUT", "/api/drive/v1/objects/drive/keep.txt", { ...headers(token, "drive.write"), "content-type": "text/plain" }, Buffer.from("persisted"));
    assert.equal(put.status, 200, put.body.toString("utf8"));
  } finally {
    await new Promise((resolve) => h.server.close(resolve));
    await first.close();
  }
  const second = await createDevPreview(dir);
  h = await serve(second);
  try {
    assert.equal(await readFile(path.join(dir, "dev-secrets.json"), "utf8"), saved1, "secrets file is not regenerated");
    const { token } = JSON.parse((await request(h.port, "GET", "/api/drive/dev-session")).body.toString("utf8"));
    const got = await request(h.port, "GET", "/api/drive/v1/objects/drive/keep.txt", headers(token, "drive.read"));
    assert.equal(got.status, 200, got.body.toString("utf8"));
    assert.equal(got.body.toString("utf8"), "persisted");
  } finally {
    await new Promise((resolve) => h.server.close(resolve));
    await second.close();
  }
});
