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
    const body = (await res.json()) as ConjureReply | null;
    // A JSON `null` (or other non-object) reply is an outage too: callers read fields off the reply.
    if (!body || typeof body !== "object") return { error: "Conjure is unavailable right now." };
    return res.ok ? body : { error: typeof body.error === "string" && body.error ? body.error : "Conjure is unavailable right now." };
  } catch {
    // A thrown route or a reply that is not JSON is an outage, not a crash of the search box.
    return { error: "Conjure is unavailable right now." };
  }
}

/** Validates the @conjure payload: only real strings count (String() would turn an object into "[object Object]"). */
export function parseConjureInput(input: unknown): { text: string; context: string } {
  const value = (input ?? {}) as { text?: unknown; context?: unknown };
  const text = typeof value.text === "string" ? value.text.slice(0, 8000) : "";
  if (!text.trim()) throw new Error("Write @conjure and a question.");
  return { text, context: typeof value.context === "string" ? value.context.slice(0, 20000) : "" };
}

/** Validates a follow-up ticket ("<id>.<signature>"): it is spliced into a URL path, so only word chars and "-" are allowed. */
export function parseConjureTicket(input: unknown): { ticket: string } {
  const raw = (input as { ticket?: unknown } | null | undefined)?.ticket;
  const ticket = typeof raw === "string" ? raw : "";
  if (!/^[\w-]+\.[\w-]+$/.test(ticket)) throw new Error("Unknown forecast.");
  return { ticket };
}
