/**
 * The @scalvs call itself, server side (no framework imports, so it is testable with node --test).
 *
 *   @conjure <question>          a live Conjure™ forecast (see conjure.ts)
 *   @scalvs / @scalus <task>     the SCALVS agent, which runs on an OpenClaw gateway
 *
 * "@openclaw" is not a trigger. The gateway token stays on the server.
 */
import { hasOpenClawMention, openClawRoutesFromEnv } from "../../../server/openclaw/openclaw.mjs";
import { SLOW_DOWN, scalvsLimiter, type UserLimiter } from "./user-limit.ts";

export type ScalvsReply = { mention?: boolean; text?: string; agent?: string; error?: string };

/** Sends the search box's @scalvs task to the SCALVS agent for this signed-in person. */
export async function askScalvsFor(
  env: Record<string, string | undefined>,
  input: { text: string; context?: string; user: string },
  options: { fetch?: typeof fetch; limiter?: UserLimiter } = {},
): Promise<ScalvsReply> {
  // Only a real @scalvs task reaches the gateway, so only that counts against the person's limit.
  const release = hasOpenClawMention(input.text) ? (options.limiter ?? scalvsLimiter).acquire(input.user) : () => {};
  if (!release) return { mention: true, error: SLOW_DOWN };
  try {
    return await ask(env, input, options);
  } finally {
    release();
  }
}

async function ask(
  env: Record<string, string | undefined>,
  input: { text: string; context?: string; user: string },
  options: { fetch?: typeof fetch },
): Promise<ScalvsReply> {
  const routes = openClawRoutesFromEnv(env, { product: "exchange", prefix: "/scalvs", fetch: options.fetch });
  try {
    const res = await routes(
      new Request("https://exchange.local/scalvs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.text, context: input.context }) }),
      { user: input.user },
    );
    if (!res) return { error: "SCALVS is unavailable." };
    const body = (await res.json()) as ScalvsReply;
    return res.ok ? body : { error: body.error || "SCALVS is unavailable right now." };
  } catch {
    // A thrown route or a reply that is not JSON is an outage, not a crash of the search box.
    return { error: "SCALVS is unavailable right now." };
  }
}
