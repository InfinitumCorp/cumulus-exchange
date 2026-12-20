import { SUPABASE_PROJECT } from "./limits.mjs";

const DENY = ["supabase.co", "supabase.com", SUPABASE_PROJECT.ref, "pooler.supabase"];

/**
 * Hard stop for the known live project. A future swap is a config change plus
 * CUMULUS_ALLOW_SUPABASE=I-understand-this-touches-prod. Tests never set that.
 * @param {string | undefined} value
 * @param {NodeJS.ProcessEnv} [env]
 */
export function assertNotLiveSupabase(value, env = process.env) {
  const raw = String(value ?? "").toLowerCase();
  // The URL parser decodes "supabase%2Eco" and folds fullwidth letters, so the normalized host
  // is checked as well as the raw text; otherwise those spellings reach the live project.
  let host = "";
  try {
    host = new URL(raw).hostname;
  } catch {
    // Not a URL (a bare host or connection string): the raw text check still applies.
  }
  const hit = DENY.find((needle) => raw.includes(needle) || host.includes(needle));
  if (!hit) return;
  const allow = env.CUMULUS_ALLOW_SUPABASE === "I-understand-this-touches-prod";
  if (!allow) {
    throw new Error(
      `Refusing live Supabase target (${hit}). Cumulus Drive stays on local disk, local Postgres, or a local container.`,
    );
  }
}

export function assertLoopbackEndpoint(endpoint) {
  const url = new URL(endpoint);
  // URL keeps the brackets on IPv6 hosts, so "[::1]" is the loopback spelling here.
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("S3 container tests only accept a loopback endpoint");
  }
}
