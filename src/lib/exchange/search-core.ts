/**
 * The @search call itself, server side (no framework imports, so it is testable with node --test).
 *
 *   @search <question>   Infinitum Search: reads the web and answers with numbered sources
 *
 * Search engine and model keys stay on the server.
 */
import { searchRoutesFromEnv } from "../../../server/search/search.mjs";

export type SearchSource = { n: number; title: string; url: string; snippet: string };
export type SearchReply = { mention?: boolean; query?: string; answer?: string | null; sources?: SearchSource[]; error?: string };

/** Runs the search box's @search question for this signed-in person. */
export async function searchFor(
  env: Record<string, string | undefined>,
  input: { text: string; context?: string; user: string },
  options: { fetch?: typeof fetch } = {},
): Promise<SearchReply> {
  const routes = searchRoutesFromEnv(env, { prefix: "/search", fetch: options.fetch });
  try {
    const res = await routes(
      new Request("https://exchange.local/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.text, context: input.context }) }),
      { user: input.user },
    );
    if (!res) return { error: "Search is unavailable." };
    const body = (await res.json()) as SearchReply | null;
    // A JSON `null` (or other non-object) reply is an outage too: callers read fields off the reply.
    if (!body || typeof body !== "object") return { error: "Search is unavailable right now." };
    return res.ok ? body : { error: typeof body.error === "string" && body.error ? body.error : "Search is unavailable right now." };
  } catch {
    // A thrown route or a reply that is not JSON is an outage, not a crash of the search box.
    return { error: "Search is unavailable right now." };
  }
}

/** The answer and its sources as plain text for the search box. */
export function searchAsText(reply: SearchReply): string {
  // A malformed gateway reply (sources not an array, or non-object entries) must not crash the search box.
  // Entries without a string url are dropped; a missing title falls back to the url (never prints "undefined").
  const list = Array.isArray(reply.sources) ? reply.sources.filter((s) => s && typeof s === "object" && typeof s.url === "string" && s.url) : [];
  const sources = list.map((s, i) => `[${typeof s.n === "number" ? s.n : i + 1}] ${typeof s.title === "string" && s.title ? s.title : s.url}\n    ${s.url}`).join("\n");
  return `${(typeof reply.answer === "string" && reply.answer) || "No written answer: here are the sources."}${sources ? `\n\nSources\n${sources}` : ""}`;
}
