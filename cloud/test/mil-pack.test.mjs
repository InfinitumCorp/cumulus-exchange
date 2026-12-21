import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stageOffline, verifyBundle } from "../mil/pack.mjs";

const cloudRoot = fileURLToPath(new URL("..", import.meta.url));

test("offline bundle matches its digest and notices a changed byte", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-bundle-"));
  try {
    const staged = await stageOffline({ outDir: dir, createdAt: "2026-12-13T06:00:00.000Z" });
    assert.equal(staged.manifest.edition, "mil");
    assert.equal(staged.manifest.withDeps, false);
    assert.equal(
      staged.manifest.files.some((file) => file.path.startsWith("cloud/node_modules/")),
      false,
    );
    assert.equal(staged.manifest.files.some((file) => file.path === "cloud/mil/main.mjs"), true);
    assert.equal(staged.manifest.files.some((file) => file.path === "src/lib/geo/hook.mjs"), true);
    const checked = await verifyBundle(dir, staged.digest);
    assert.equal(checked.files, staged.files);
    await assert.rejects(() => verifyBundle(dir, "0".repeat(64)), /carried digest/);
    const readme = path.join(dir, "cloud/mil/README.md");
    const original = await readFile(readme);
    await writeFile(readme, Buffer.concat([original, Buffer.from("\n")]));
    await assert.rejects(() => verifyBundle(dir), /Checksum mismatch/);
    await writeFile(readme, original);
    const manifestPath = path.join(dir, "MANIFEST.json");
    const manifest = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, manifest.replace("cumulus-mil-bundle-v1", "cumulus-mil-bundle-v9"));
    await assert.rejects(() => verifyBundle(dir), /MANIFEST.sha256 does not match/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pack cli prints a digest the verify command accepts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-pack-"));
  try {
    const packed = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["mil/pack.mjs", "--out", dir], {
        cwd: cloudRoot,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(packed.code, 0, packed.stderr);
    const digest = packed.stderr.trim().split("\n").pop();
    assert.match(digest, /^[0-9a-f]{64}$/);
    const verified = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["mil/pack.mjs", "--verify", "--dir", dir, "--digest", digest], {
        cwd: cloudRoot,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("exit", (code) => resolve({ code, stderr }));
    });
    assert.equal(verified.code, 0, verified.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("verify rejects extra files, missing files, foreign formats and escaping paths", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-bundle-"));
  try {
    const staged = await stageOffline({ outDir: dir, createdAt: "2026-12-13T06:00:00.000Z" });
    const extra = path.join(dir, "EXTRA.txt");
    await writeFile(extra, "x");
    await assert.rejects(() => verifyBundle(dir), /extra file EXTRA\.txt/);
    await rm(extra);
    const victim = path.join(dir, "cloud/mil/README.md");
    const original = await readFile(victim);
    await rm(victim);
    await assert.rejects(() => verifyBundle(dir), /missing cloud\/mil\/README\.md/);
    await writeFile(victim, original);

    // Re-seal the manifest so only the content checks can reject it.
    const reseal = async (mutate) => {
      const manifest = JSON.parse(await readFile(path.join(dir, "MANIFEST.json"), "utf8"));
      mutate(manifest);
      const body = `${JSON.stringify(manifest, null, 2)}\n`;
      await writeFile(path.join(dir, "MANIFEST.json"), body);
      const { createHash } = await import("node:crypto");
      await writeFile(path.join(dir, "MANIFEST.sha256"), `${createHash("sha256").update(body).digest("hex")}\n`);
    };
    await reseal((m) => {
      m.edition = "other";
    });
    await assert.rejects(() => verifyBundle(dir), /Not a MIL offline bundle/);
    await reseal((m) => {
      m.edition = "mil";
      m.files[0].path = "../outside.txt";
    });
    await assert.rejects(() => verifyBundle(dir), /escapes the bundle/);
    assert.ok(staged.files > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
