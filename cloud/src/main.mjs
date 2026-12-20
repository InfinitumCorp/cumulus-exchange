import http from "node:http";
import path from "node:path";
import { createServer, masterKeyFromEnv } from "./server.mjs";
import { assertNotLiveSupabase } from "./guard.mjs";
import { LIMITS } from "./limits.mjs";
import { assertHttpUrl, loadConfig, parseJwksJson, parsePort } from "./config.mjs";
import { log } from "./log.mjs";
import { prepareGeo } from "./geo.mjs";
import { installShutdown } from "./shutdown.mjs";

/**
 * Local process entry. Refuses the live Supabase project unless an explicit
 * override is present. This file is not started by tests or by a deploy.
 */
const env = process.env;
for (const name of ["CUMULUS_KMS_MASTER_KEY", "CUMULUS_BOOTSTRAP_TOKEN", "CUMULUS_SHARE_SECRET"]) {
  if (!env[name] || env[name].length < 16) {
    console.error(`${name} is required. Refusing to start.`);
    process.exit(1);
  }
}
// A 16+ character key can still be the wrong size; fail here with a message, not a stack trace later.
let masterKey;
try {
  masterKey = masterKeyFromEnv(env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "invalid CUMULUS_KMS_MASTER_KEY");
  process.exit(1);
}
// Refusing the live project is a configuration error: say so and exit 1, with no stack trace.
function refuseLiveSupabase(value) {
  try {
    assertNotLiveSupabase(value);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Refusing live Supabase target");
    process.exit(1);
  }
}
if (env.CUMULUS_S3_ENDPOINT) refuseLiveSupabase(env.CUMULUS_S3_ENDPOINT);
if (env.DATABASE_URL) refuseLiveSupabase(env.DATABASE_URL);

let config;
try {
  config = loadConfig(env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "invalid configuration");
  process.exit(1);
}
// Validate the port before opening the database or storage, so a typo fails fast and cleanly.
let port;
try {
  port = parsePort(env.CUMULUS_PORT);
} catch (error) {
  console.error(error instanceof Error ? error.message : "invalid CUMULUS_PORT");
  process.exit(1);
}
let staticJwks;
try {
  staticJwks = parseJwksJson(env.CUMULUS_KEYCLOAK_JWKS_JSON);
} catch (error) {
  console.error(error instanceof Error ? error.message : "invalid CUMULUS_KEYCLOAK_JWKS_JSON");
  process.exit(1);
}
// Any value other than "s3" silently selects the filesystem driver, so a typo would store blobs on local disk.
const storageDriver = env.CUMULUS_STORAGE_DRIVER || "filesystem";
if (!["filesystem", "s3"].includes(storageDriver)) {
  console.error(`Unknown CUMULUS_STORAGE_DRIVER ${storageDriver}. Use filesystem or s3.`);
  process.exit(1);
}
if (storageDriver === "s3") {
  const missing = ["CUMULUS_S3_ENDPOINT", "CUMULUS_S3_BUCKET", "CUMULUS_S3_ACCESS_KEY", "CUMULUS_S3_SECRET_KEY"].filter((name) => !env[name]);
  if (missing.length > 0) {
    console.error(`${missing.join(", ")} required when CUMULUS_STORAGE_DRIVER=s3.`);
    process.exit(1);
  }
  // A malformed endpoint would otherwise surface as an SDK error on the first upload.
  try {
    assertHttpUrl(env.CUMULUS_S3_ENDPOINT, "CUMULUS_S3_ENDPOINT");
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
// People sign in with Cumulus ID. "keycloak" and "supabase" remain for deployments that opt in.
const authMode = env.CUMULUS_AUTH_MODE || "cid";
if (!["cid", "keycloak", "supabase"].includes(authMode)) {
  console.error(`Unknown CUMULUS_AUTH_MODE ${authMode}. Use cid, keycloak or supabase.`);
  process.exit(1);
}
if (authMode === "supabase") {
  if (!env.CUMULUS_SUPABASE_URL) {
    console.error("CUMULUS_SUPABASE_URL is required when CUMULUS_AUTH_MODE=supabase.");
    process.exit(1);
  }
  // The URL is concatenated into the issuer and JWKS URL, so a malformed value must fail here.
  try {
    assertHttpUrl(env.CUMULUS_SUPABASE_URL, "CUMULUS_SUPABASE_URL");
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  refuseLiveSupabase(env.CUMULUS_SUPABASE_URL);
}
const supabaseUrl = env.CUMULUS_SUPABASE_URL?.replace(/\/+$/, "");
const dataDir = path.resolve(env.CUMULUS_DATA_DIR || "cloud/var");
let prepared = null;
try {
  prepared = await prepareGeo({
    env,
    argv: process.argv.slice(2),
    dataDir,
    geoDir: env.INFINITUM_GEO_DIR || path.resolve(import.meta.dirname, "../../data/geo"),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : "geo setting refused");
  process.exit(1);
}
if (prepared?.warning) log("warn", "geo datasets unavailable", { err: prepared.warning });
const geo = prepared?.index ? { enabled: true, index: prepared.index } : null;
// An unreachable database or unusable storage target fails here; report it without a stack trace.
let app;
try {
  app = await createServer({
    config,
    masterKey,
    bootstrapToken: env.CUMULUS_BOOTSTRAP_TOKEN,
    shareSecret: env.CUMULUS_SHARE_SECRET,
    authMode,
    issuer: authMode === "supabase" ? `${supabaseUrl}/auth/v1` : config.issuer,
    audience: config.audience,
    jwksUrl:
      authMode === "supabase"
        ? `${supabaseUrl}/auth/v1/.well-known/jwks.json`
        : staticJwks
          ? undefined
          : config.jwksUrl,
    jwks: authMode === "supabase" ? undefined : staticJwks,
    databaseUrl: env.DATABASE_URL,
    sqlitePath: env.DATABASE_URL ? undefined : path.join(dataDir, "drive.sqlite"),
    blobsDir: path.join(dataDir, "blobs"),
    storageDriver,
    s3: {
      endpoint: env.CUMULUS_S3_ENDPOINT,
      region: env.CUMULUS_S3_REGION || "us-east-1",
      bucket: env.CUMULUS_S3_BUCKET,
      accessKeyId: env.CUMULUS_S3_ACCESS_KEY,
      secretAccessKey: env.CUMULUS_S3_SECRET_KEY,
      loopbackOnly: false,
    },
    limits: LIMITS,
    geo,
    // Where `node scripts/backup.mjs backup --dir` writes; /metrics reports its manifest's time.
    backupDir: env.CUMULUS_BACKUP_DIR ? path.resolve(env.CUMULUS_BACKUP_DIR) : undefined,
  });
} catch (error) {
  console.error(`cumulus-drive could not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const bind = env.CUMULUS_BIND || "127.0.0.1";
const server = http.createServer(app.handle);
// A failed listen() (port in use, bad bind address) is an unhandled 'error' event otherwise: it
// crashes with a stack trace and never closes the database. Report it, close the app, exit 1.
server.once("error", async (error) => {
  log("error", "cumulus-drive could not listen", { bind, port, err: error instanceof Error ? error.message : String(error) });
  try {
    await app.close();
  } catch {
    // Exiting anyway.
  }
  process.exit(1);
});
server.listen(port, bind, () => {
  if (geo) {
    console.log(JSON.stringify({ msg: "cumulus-drive listening", bind, port, driver: storageDriver, liveSupabase: false, geo: true }));
  } else {
    console.log(JSON.stringify({ msg: "cumulus-drive listening", bind, port, driver: storageDriver, liveSupabase: false }));
  }
});
installShutdown(server, () => app.close(), { onLog: (msg, fields) => log("info", msg, fields) });
