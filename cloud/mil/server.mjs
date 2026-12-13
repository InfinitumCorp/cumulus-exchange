/**
 * MIL Drive process. Wraps the commercial server factory and passes a local
 * verifier. Commercial `/healthz` is left as it is; this wrapper answers first
 * on the MIL process only.
 */

import { createServer } from "../src/server.mjs";
import { assertNotLiveSupabase } from "../src/guard.mjs";
import { corsHeaders } from "../src/config.mjs";
import { createMilVerifier } from "./auth.mjs";
import { loadMilProfile, publicPosture } from "./profile.mjs";

function sendJson(res, status, body, extra = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...extra });
  res.end(payload);
}

export async function createMilServer(options) {
  const profile = options.profile ?? loadMilProfile(options.env ?? {});
  if (profile.databaseUrl) assertNotLiveSupabase(profile.databaseUrl, profile.env);
  if (profile.s3?.endpoint) assertNotLiveSupabase(profile.s3.endpoint, profile.env);
  const verifier =
    options.verifier ??
    createMilVerifier({
      issuer: profile.issuer,
      audience: profile.audience,
      jwks: profile.jwks,
      maxTokenSeconds: profile.maxTokenSeconds,
      now: options.now,
    });
  const config = profile.config;
  const app = await createServer({
    verifier,
    config,
    masterKey: options.masterKey,
    bootstrapToken: profile.bootstrapToken,
    shareSecret: profile.shareSecret,
    databaseUrl: profile.databaseUrl,
    sqlitePath: options.sqlitePath,
    blobsDir: options.blobsDir,
    storageDriver: profile.storageDriver,
    s3: profile.s3 ?? undefined,
    limits: profile.limits,
    geo: null,
    backupDir: options.backupDir,
    publicBaseUrl: config.publicBaseUrl,
    corsOrigins: config.corsOrigins,
    now: options.now,
  });
  const posture = publicPosture(profile);
  const allowlist = config.corsOrigins;

  async function handle(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    const cors = corsHeaders(origin, allowlist);
    if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/v1/edition")) {
      const body = url.pathname === "/healthz" ? { ok: true, service: "cumulus-drive", ...posture } : posture;
      sendJson(res, 200, body, cors);
      return;
    }
    return app.handle(req, res);
  }

  return {
    profile,
    posture,
    drive: app.drive,
    metrics: app.metrics,
    handle,
    close: () => app.close(),
  };
}
