import { createMetrics } from "./metrics.mjs";
import { openDatabase } from "./db.mjs";
import { createFilesystemDriver, createS3Driver } from "./storage.mjs";
import { createCidVerifier, createKeycloakVerifier, createSupabaseVerifier } from "./auth.mjs";
import { createDrive, createHandler } from "./drive.mjs";
import { parseLegacyKey, parseMasterKey } from "./crypto.mjs";
import { assertNotLiveSupabase } from "./guard.mjs";
import { loadConfig } from "./config.mjs";

/**
 * Local Cumulus Drive. Default storage is the filesystem driver.
 * This factory does not contact Supabase.
 */
export async function createServer(options) {
  const db = options.db ?? (await openDatabase({ databaseUrl: options.databaseUrl, sqlitePath: options.sqlitePath }));
  let storage = options.storage;
  if (!storage) {
    if (options.storageDriver === "s3") {
      assertNotLiveSupabase(options.s3.endpoint);
      storage = createS3Driver({ ...options.s3, loopbackOnly: options.s3.loopbackOnly === true });
      await storage.ensureBucket();
    } else {
      storage = createFilesystemDriver(options.blobsDir, { masterKey: options.masterKey });
    }
  }
  const config = options.config ?? loadConfig(options.env ?? {});
  const metrics = options.metrics ?? createMetrics();
  const authMode = options.authMode ?? "cid";
  const verifier =
    options.verifier ??
    (authMode === "cid"
      ? createCidVerifier({
          issuer: options.cidIssuer ?? config.cidIssuer,
          audiences: options.cidAudiences ?? config.cidAudiences,
          jwks: options.cidJwks,
        })
      : authMode === "supabase"
      ? createSupabaseVerifier({
          issuer: options.issuer,
          jwksUrl: options.jwksUrl,
        })
      : createKeycloakVerifier({
          issuer: options.issuer ?? config.issuer,
          audience: options.audience ?? config.audience,
          jwks: options.jwks,
          jwksUrl: options.jwks ? undefined : (options.jwksUrl ?? config.jwksUrl),
        }));
  const drive = createDrive({
    db,
    storage,
    masterKey: options.masterKey,
    legacyKey: options.legacyKey,
    shareSecret: options.shareSecret,
    limits: options.limits,
    now: options.now,
    metrics,
    publicBaseUrl: options.publicBaseUrl ?? config.publicBaseUrl,
  });
  const handle = createHandler(drive, {
    verifier,
    bootstrapToken: options.bootstrapToken,
    metrics,
    now: options.now,
    corsOrigins: options.corsOrigins ?? config.corsOrigins,
    geo: options.geo ?? null,
  });
  return {
    drive,
    handle,
    metrics,
    async close() {
      await db.close();
    },
  };
}

export function masterKeyFromEnv(env = process.env) {
  return parseMasterKey(env.CUMULUS_KMS_MASTER_KEY);
}

/** Optional 32-byte key from before inf512-v1, used only to open and migrate old objects. */
export function legacyKeyFromEnv(env = process.env) {
  return parseLegacyKey(env.CUMULUS_KMS_LEGACY_KEY);
}
