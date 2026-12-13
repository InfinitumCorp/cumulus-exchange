import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair } from "jose";
import { loadMilProfile } from "../mil/profile.mjs";
import { sealBackup, verifySeal } from "../mil/transfer.mjs";

const cloudRoot = fileURLToPath(new URL("..", import.meta.url));
const { publicKey } = await generateKeyPair("RS256");
const jwk = await exportJWK(publicKey);
jwk.alg = "RS256";
jwk.kid = "mil-1";
jwk.use = "sig";

function envFor(overrides = {}) {
  return {
    CUMULUS_EDITION: "mil",
    CUMULUS_MIL_AIRGAP: "1",
    CUMULUS_MIL_REGION: "gov-west",
    CUMULUS_MIL_ROLE: "region",
    CUMULUS_MIL_SITE: "region",
    CUMULUS_MIL_CLASSIFICATION: "cui",
    CUMULUS_ROOT_DOMAIN: "gov.example.test",
    CUMULUS_MIL_ISSUER: "https://id.gov.example.test/realms/mil",
    CUMULUS_MIL_AUDIENCE: "mil-drive",
    CUMULUS_KMS_MASTER_KEY: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
    CUMULUS_BOOTSTRAP_TOKEN: "bootstrap-token-value",
    CUMULUS_SHARE_SECRET: "share-secret-value-01",
    CUMULUS_MIL_TRANSFER_KEY: "transfer-key-value-32characters!!",
    CUMULUS_MIL_JWKS_JSON: JSON.stringify({ keys: [jwk] }),
    ...overrides,
  };
}

async function backupDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "cumulus-mil-seal-"));
  const manifest = {
    format: "cumulus-drive-backup-v1",
    createdAt: "2026-12-13T06:00:00.000Z",
    files: [],
    note: "Ciphertext and metadata only. The master key and share secret are not in this backup.",
  };
  await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

test("seal binds a backup to the region and refuses a downgrade or a swapped region", async () => {
  const dir = await backupDir();
  const profile = loadMilProfile(envFor({ CUMULUS_MIL_CLASSIFICATION: "restricted" }));
  const seal = await sealBackup({ dir, profile, sealedAt: "2026-12-13T06:00:00.000Z" });
  assert.equal(seal.classification, "restricted");
  assert.equal(JSON.stringify(seal).includes(profile.transferKey), false);
  const opened = await verifySeal({ dir, profile });
  assert.equal(opened.region, "gov-west");
  await assert.rejects(
    () => verifySeal({ dir, profile: loadMilProfile(envFor({ CUMULUS_MIL_CLASSIFICATION: "unclassified" })) }),
    /cannot move onto/,
  );
  await assert.rejects(
    () => verifySeal({ dir, profile: loadMilProfile(envFor({ CUMULUS_MIL_REGION: "gov-east", CUMULUS_MIL_CLASSIFICATION: "restricted" })) }),
    /does not match this node/,
  );
  const manifestPath = path.join(dir, "manifest.json");
  const original = await readFile(manifestPath, "utf8");
  await writeFile(manifestPath, original.replace("files", "filez"));
  await assert.rejects(() => verifySeal({ dir, profile }), /does not match this backup/);
});

test("transfer cli verifies a seal from the enclave environment", async () => {
  const dir = await backupDir();
  const env = envFor();
  const seal = spawn(process.execPath, ["mil/transfer.mjs", "seal", "--dir", dir], {
    cwd: cloudRoot,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  const sealed = await new Promise((resolve) => {
    let stderr = "";
    seal.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    seal.on("exit", (code) => resolve({ code, stderr }));
  });
  assert.equal(sealed.code, 0, sealed.stderr);
  const verified = spawn(process.execPath, ["mil/transfer.mjs", "verify", "--dir", dir], {
    cwd: cloudRoot,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  const result = await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    verified.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    verified.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    verified.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /mil seal verified/);
});
