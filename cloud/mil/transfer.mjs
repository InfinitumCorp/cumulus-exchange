/**
 * Sneakernet seal for a Drive backup directory. The seal binds the backup
 * manifest to a region and a classification. It does not contain the master
 * key. Restore still goes through scripts/restore.mjs after verify succeeds.
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sha256 } from "../src/crypto.mjs";
import { classificationRank } from "./regions.mjs";
import { loadMilProfile, MilProfileError } from "./profile.mjs";

const SEAL = "mil-seal.json";

function macHex(transferKey, body) {
  return createHmac("sha256", transferKey).update(body).digest("hex");
}

function signedBody(fields) {
  const ordered = {};
  for (const key of Object.keys(fields).sort()) ordered[key] = fields[key];
  return JSON.stringify(ordered);
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export async function sealBackup({ dir, profile, sealedAt = new Date().toISOString() }) {
  const raw = await readFile(path.join(dir, "manifest.json"));
  const manifest = JSON.parse(raw.toString("utf8"));
  if (manifest.format !== "cumulus-drive-backup-v1") throw new Error("Unknown backup format");
  const fields = {
    v: 1,
    edition: "mil",
    region: profile.region,
    site: profile.site,
    role: profile.role,
    classification: profile.classification,
    manifestSha256: sha256(raw),
    sealedAt,
  };
  const body = signedBody(fields);
  const seal = { ...fields, alg: "hmac-sha256", mac: macHex(profile.transferKey, body) };
  await writeFile(path.join(dir, SEAL), `${JSON.stringify(seal, null, 2)}\n`, { mode: 0o600 });
  return seal;
}

export async function verifySeal({ dir, profile }) {
  const raw = await readFile(path.join(dir, "manifest.json"));
  const seal = JSON.parse(await readFile(path.join(dir, SEAL), "utf8"));
  if (seal.v !== 1 || seal.edition !== "mil" || seal.alg !== "hmac-sha256") {
    throw new Error("MIL seal was refused");
  }
  const fields = {
    v: seal.v,
    edition: seal.edition,
    region: seal.region,
    site: seal.site,
    role: seal.role,
    classification: seal.classification,
    manifestSha256: seal.manifestSha256,
    sealedAt: seal.sealedAt,
  };
  const expected = macHex(profile.transferKey, signedBody(fields));
  if (!safeEqualHex(expected, seal.mac)) throw new Error("MIL seal was refused");
  if (sha256(raw) !== seal.manifestSha256) throw new Error("MIL seal does not match this backup");
  if (seal.region !== profile.region) {
    throw new Error(`MIL seal region ${seal.region} does not match this node (${profile.region})`);
  }
  if (classificationRank(seal.classification) > classificationRank(profile.classification)) {
    throw new Error(
      `MIL seal classification ${seal.classification} cannot move onto a ${profile.classification} node`,
    );
  }
  return seal;
}

async function profileFromEnv() {
  let jwksText = process.env.CUMULUS_MIL_JWKS_JSON || "";
  if (!jwksText && process.env.CUMULUS_MIL_JWKS_FILE) {
    jwksText = await readFile(process.env.CUMULUS_MIL_JWKS_FILE, "utf8");
  }
  return loadMilProfile(process.env, { jwksText });
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const dirFlag = process.argv.indexOf("--dir");
  const dir = dirFlag === -1 ? "" : process.argv[dirFlag + 1] || "";
  if ((command !== "seal" && command !== "verify") || !dir) {
    console.error("usage: node mil/transfer.mjs seal|verify --dir <backup dir>");
    process.exit(1);
  }
  try {
    const profile = await profileFromEnv();
    const seal =
      command === "seal"
        ? await sealBackup({ dir: path.resolve(dir), profile })
        : await verifySeal({ dir: path.resolve(dir), profile });
    console.log(
      JSON.stringify({
        msg: command === "seal" ? "mil seal written" : "mil seal verified",
        region: seal.region,
        classification: seal.classification,
      }),
    );
  } catch (error) {
    if (error instanceof MilProfileError) console.error(error.message);
    else console.error(error instanceof Error ? error.message : "MIL seal failed");
    process.exit(1);
  }
}
