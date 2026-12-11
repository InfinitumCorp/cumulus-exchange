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

type Routes = ReturnType<typeof searchRoutesFromEnv>;
// One routes instance per env (and test fetch): its per-person limit and robots.txt cache live
// inside it, so building it per call let anyone search without limit.
const routesByEnv = new WeakMap<object, Map<typeof fetch | undefined, Routes>>();

function routesFor(env: Record<string, string | undefined>, fetchImpl: typeof fetch | undefined): Routes {
  let byFetch = routesByEnv.get(env);
  if (!byFetch) {
    byFetch = new Map();
    routesByEnv.set(env, byFetch);
  }
  let routes = byFetch.get(fetchImpl);
  if (!routes) {
    routes = searchRoutesFromEnv(env, { prefix: "/search", fetch: fetchImpl });
    byFetch.set(fetchImpl, routes);
  }
  return routes;
}

/** Runs the search box's @search question for this signed-in person. */
export async function searchFor(
  env: Record<string, string | undefined>,
  input: { text: string; context?: string; user: string },
  options: { fetch?: typeof fetch } = {},
): Promise<SearchReply> {
  const routes = routesFor(env, options.fetch);
  try {
    const res = await routes(
      new Request("https://exchange.local/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.text, context: input.context }) }),
      { user: input.user },
    );
    if (!res) return { error: "Search is unavailable." };
    const body = (await res.json()) as SearchReply;
    return res.ok ? body : { error: body.error || "Search is unavailable right now." };
  } catch {
    // A thrown route or a reply that is not JSON is an outage, not a crash of the search box.
    return { error: "Search is unavailable right now." };
  }
}

/** The answer and its sources as plain text for the search box. */
export function searchAsText(reply: SearchReply): string {
  const sources = (reply.sources ?? []).map((s) => `[${s.n}] ${s.title}\n    ${s.url}`).join("\n");
  return `${reply.answer || "No written answer: here are the sources."}${sources ? `\n\nSources\n${sources}` : ""}`;
}
