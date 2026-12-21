/**
 * The @conjure server call, minus the framework imports (so it is testable with node --test).
 */
import type { ConjureRouteHandler } from "../../../server/conjure/conjure.mjs";

export type ConjureReply = { mention?: boolean; text?: string; ticket?: string | null; prediction?: { status: string } | null; error?: string };

/** Runs a Conjure route for this person; an outage becomes `{ error }`, never a throw. */
export async function callConjure(routes: () => Promise<ConjureRouteHandler>, request: Request, user: string): Promise<ConjureReply> {
  try {
    const res = await (await routes())(request, { user });
    if (!res) return { error: "Conjure is unavailable." };
    const body = (await res.json()) as ConjureReply;
    return res.ok ? body : { error: body.error || "Conjure is unavailable right now." };
  } catch {
    // A thrown route or a reply that is not JSON is an outage, not a crash of the search box.
    return { error: "Conjure is unavailable right now." };
  }
}
