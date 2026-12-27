/**
 * MIL process entry. Refuses to listen unless the air-gap profile loads.
 * Fetch to anything other than loopback (and names the profile already allowed)
 * throws. This is not a host firewall: keep egress closed on the enclave too.
 */

import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { masterKeyFromEnv } from "../src/server.mjs";
import { installShutdown } from "../src/shutdown.mjs";
import { log } from "../src/log.mjs";
import { installAirgapFetch } from "./net.mjs";
import { loadMilProfile, MilProfileError } from "./profile.mjs";
import { createMilServer } from "./server.mjs";

const env = process.env;
let jwksText = env.CUMULUS_MIL_JWKS_JSON || "";
if (!jwksText && env.CUMULUS_MIL_JWKS_FILE) {
  try {
    jwksText = await readFile(env.CUMULUS_MIL_JWKS_FILE, "utf8");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "MIL JWKS file could not be read");
    process.exit(1);
  }
}

let profile;
try {
  profile = loadMilProfile(env, { jwksText });
} catch (error) {
  if (error instanceof MilProfileError) console.error(error.message);
  else console.error(error instanceof Error ? error.message : "MIL profile was refused");
  process.exit(1);
}

installAirgapFetch(profile.fetchAllow);

let masterKey;
try {
  masterKey = masterKeyFromEnv(env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "master key was refused");
  process.exit(1);
}

const dataDir = path.resolve(env.CUMULUS_DATA_DIR || "/data");
const app = await createMilServer({
  profile,
  masterKey,
  sqlitePath: profile.databaseUrl ? undefined : path.join(dataDir, "drive.sqlite"),
  blobsDir: path.join(dataDir, "blobs"),
  backupDir: env.CUMULUS_BACKUP_DIR ? path.resolve(env.CUMULUS_BACKUP_DIR) : undefined,
});

const port = Number(env.CUMULUS_PORT || 8092);
const bind = env.CUMULUS_BIND || "127.0.0.1";
const server = http.createServer(app.handle);
server.listen(port, bind, () => {
  const address = server.address();
  const listening = typeof address === "object" && address ? address.port : port;
  console.log(
    JSON.stringify({
      msg: "cumulus-drive listening",
      edition: "mil",
      airgap: true,
      region: profile.region,
      role: profile.role,
      site: profile.site,
      classification: profile.classification,
      bind,
      port: listening,
      driver: profile.storageDriver,
    }),
  );
});
installShutdown(server, () => app.close(), { onLog: (msg, fields) => log("info", msg, fields) });
