/**
 * Offline bundle of the MIL Drive tree. The connected build machine writes the
 * directory and prints MANIFEST.sha256. The disconnected host checks that
 * digest, which the operator carries separately, then checks every file.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, copyFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

const FILES = [
  "cloud/package.json",
  "cloud/package-lock.json",
  "cloud/Dockerfile.mil",
  "cloud/Dockerfile.mil.dockerignore",
  "cloud/deploy/docker-compose.mil.yml",
  "cloud/scripts/backup.mjs",
  "cloud/scripts/restore.mjs",
  "cloud/scripts/migrate.mjs",
  "cloud/scripts/check-licenses.mjs",
  "src/lib/geo/hook.mjs",
  "src/lib/geo/match.mjs",
  "src/lib/geo/protobuf.mjs",
];

const TREES = ["cloud/src", "cloud/mil", "cloud/migrations"];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function walk(dir, base, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const relative = path.join(base, entry.name).split(path.sep).join("/");
    if (entry.isDirectory()) await walk(full, relative, out);
    else if (entry.isFile()) out.push({ full, relative });
  }
}

async function listSources(withDeps) {
  const files = [];
  for (const relative of FILES) {
    files.push({ full: path.join(repoRoot, relative), relative });
  }
  for (const tree of TREES) {
    await walk(path.join(repoRoot, tree), tree, files);
  }
  if (withDeps) {
    const modules = path.join(repoRoot, "cloud/node_modules");
    try {
      await stat(modules);
    } catch {
      throw new Error("cloud/node_modules is missing. Run npm ci in cloud/ on the connected build machine.");
    }
    await walk(modules, "cloud/node_modules", files);
  }
  files.sort((a, b) => (a.relative < b.relative ? -1 : 1));
  return files;
}

export async function stageOffline({ outDir, withDeps = false, createdAt = new Date().toISOString() }) {
  if (withDeps) {
    const { scanLicenses } = await import("../scripts/check-licenses.mjs");
    const { blocked } = await scanLicenses();
    if (blocked.length > 0) throw new Error(blocked.join("\n"));
  }
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const sources = await listSources(withDeps);
  const listed = [];
  for (const file of sources) {
    const dest = path.join(outDir, file.relative);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(file.full, dest);
    const bytes = await readFile(dest);
    listed.push({ path: file.relative, sha256: sha256(bytes), bytes: bytes.length });
  }
  const manifest = {
    format: "cumulus-mil-bundle-v1",
    edition: "mil",
    createdAt,
    withDeps,
    files: listed,
    note: "Compare MANIFEST.sha256 with the digest recorded on the connected build machine before install.",
  };
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(outDir, "MANIFEST.json"), body, { mode: 0o600 });
  const digest = sha256(Buffer.from(body));
  await writeFile(path.join(outDir, "MANIFEST.sha256"), `${digest}\n`, { mode: 0o600 });
  return { manifest, digest, files: listed.length };
}

async function walkBundle(dir, base, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const relative = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkBundle(full, relative, out);
    else if (entry.isFile()) out.push(relative);
  }
}

export async function verifyBundle(outDir, expectedDigest) {
  const manifestPath = path.join(outDir, "MANIFEST.json");
  const body = await readFile(manifestPath);
  const digest = sha256(body);
  const recorded = (await readFile(path.join(outDir, "MANIFEST.sha256"), "utf8")).trim();
  if (digest !== recorded) throw new Error("MANIFEST.sha256 does not match MANIFEST.json");
  if (expectedDigest && expectedDigest !== digest) throw new Error("MANIFEST.sha256 does not match the carried digest");
  const manifest = JSON.parse(body.toString("utf8"));
  if (manifest.format !== "cumulus-mil-bundle-v1" || manifest.edition !== "mil") {
    throw new Error("Not a MIL offline bundle");
  }
  const root = path.resolve(outDir);
  for (const file of manifest.files) {
    const target = path.resolve(root, String(file.path));
    if (!target.startsWith(root + path.sep)) throw new Error(`Bundle path escapes the bundle ${file.path}`);
  }
  const present = [];
  await walkBundle(outDir, "", present);
  const presentSet = new Set(present);
  const expected = new Set(manifest.files.map((file) => file.path));
  expected.add("MANIFEST.json");
  expected.add("MANIFEST.sha256");
  for (const relative of present) {
    if (!expected.has(relative)) throw new Error(`Bundle has an extra file ${relative}`);
  }
  for (const file of manifest.files) {
    if (!presentSet.has(file.path)) throw new Error(`Bundle is missing ${file.path}`);
    const bytes = await readFile(path.join(outDir, file.path));
    if (sha256(bytes) !== file.sha256 || bytes.length !== file.bytes) {
      throw new Error(`Checksum mismatch for ${file.path}`);
    }
  }
  return { digest, files: manifest.files.length };
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? "" : process.argv[index + 1] || "";
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  const verify = process.argv.includes("--verify");
  const dir = arg("--out") || arg("--dir");
  if (!dir) {
    console.error("usage: node mil/pack.mjs --out <dir> [--with-deps] | --verify --dir <dir> [--digest <hex>]");
    process.exit(1);
  }
  try {
    if (verify) {
      const result = await verifyBundle(path.resolve(dir), arg("--digest"));
      console.log(JSON.stringify({ msg: "mil bundle verified", ...result }));
    } else {
      const result = await stageOffline({ outDir: path.resolve(dir), withDeps: process.argv.includes("--with-deps") });
      console.log(JSON.stringify({ msg: "mil bundle staged", digest: result.digest, files: result.files, dir: path.resolve(dir) }));
      console.error(`Carry this digest across the air gap and pass it to --digest:\n${result.digest}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "mil bundle failed");
    process.exit(1);
  }
}
