// @ts-check

import path from "node:path";
import { geoPolicy, isGeoEnabled } from "./hook.mjs";
import { loadGeoDir } from "./load.mjs";
import { lookupCategories, lookupCountry } from "./match.mjs";

/** @type {Promise<import("./match.mjs").GeoIndex> | null} */
let cached = null;
/** @type {string | null} */
let cachedDir = null;
/** When the last load failed (ms), so a missing dataset is not re-read on every public request. */
let failedAt = 0;
const RETRY_AFTER_MS = 30_000;

export function resetGeoCache() {
  cached = null;
  cachedDir = null;
  failedAt = 0;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function geoDataDir(env = process.env) {
  if (env.INFINITUM_GEO_DIR && env.INFINITUM_GEO_DIR.trim()) return env.INFINITUM_GEO_DIR;
  return path.join(process.cwd(), "data", "geo");
}

/**
 * @param {string} dir
 * @returns {Promise<import("./match.mjs").GeoIndex>}
 */
function geoIndex(dir) {
  if (!cached || cachedDir !== dir) {
    cachedDir = dir;
    failedAt = 0;
    cached = loadGeoDir(dir).catch((error) => {
      failedAt = Date.now();
      throw error;
    });
  } else if (failedAt && Date.now() - failedAt >= RETRY_AFTER_MS) {
    cached = null;
    return geoIndex(dir);
  }
  return cached;
}

/**
 * Opt-in lookup. When INFINITUM_GEO_ENABLED is off the body is `{ enabled: false }`
 * and the dataset files are not opened.
 * @param {Request} request
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<Response>}
 */
export async function handleGeoLookup(request, env = process.env) {
  if (!isGeoEnabled(env)) return Response.json({ enabled: false });
  const url = new URL(request.url);
  const ip = (url.searchParams.get("ip") || "").slice(0, 128);
  const domain = (url.searchParams.get("domain") || "").slice(0, 253);
  try {
    const index = await geoIndex(geoDataDir(env));
    /** @type {Record<string, unknown>} */
    const body = { enabled: true, loaded: true };
    if (ip) body.country = lookupCountry(index, ip);
    if (domain) body.categories = lookupCategories(index, domain);
    const policy = geoPolicy({ ip, domain }, index, true);
    if (policy.annotation) body.annotation = policy.annotation;
    return Response.json(body);
  } catch {
    return Response.json({ enabled: true, loaded: false });
  }
}
