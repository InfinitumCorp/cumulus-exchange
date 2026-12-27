import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const cloudRoot = fileURLToPath(new URL("..", import.meta.url));

test("MIL edge compose and image stay off commercial services", async () => {
  const compose = await readFile(path.join(cloudRoot, "deploy/docker-compose.mil.yml"), "utf8");
  const image = await readFile(path.join(cloudRoot, "Dockerfile.mil"), "utf8");
  const commercial = await readFile(path.join(cloudRoot, "Dockerfile"), "utf8");
  for (const text of [compose, image]) {
    assert.equal(/supabase/i.test(text), false);
    assert.equal(text.includes("cumuluscloud.app"), false);
    assert.equal(text.includes("quay.io"), false);
    assert.equal(/minio/i.test(text), false);
  }
  assert.match(compose, /--pull never/);
  assert.match(compose, /CUMULUS_EDITION: mil/);
  assert.match(compose, /CUMULUS_MIL_AIRGAP: "1"/);
  assert.equal(compose.includes("POSTGRES_PASSWORD: cumulus"), false);
  assert.match(compose, /\$\{CUMULUS_KMS_MASTER_KEY:\?/);
  assert.match(image, /npm ci --omit=dev/);
  assert.match(image, /CMD \["node", "mil\/main.mjs"\]/);
  assert.match(image, /USER node/);
  assert.equal(image.includes("curl"), false);
  assert.equal(commercial.includes("mil/main.mjs"), false);
});
