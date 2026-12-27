import { createFileRoute } from "@tanstack/react-router";

// Ontology agent surface (REST tool calls + MCP JSON-RPC at /api/ontology/mcp).
// See src/ontology/agent-api.ts. Server-only modules are imported lazily so
// node:fs and the session verifier never reach the client bundle.

type Handler = (request: Request) => Promise<Response>;
let handlerPromise: Promise<Handler> | undefined;

function ontologyHandler(): Promise<Handler> {
  handlerPromise ??= (async () => {
    const [
      { createOntologyHttpHandler, openFileBackedService },
      { getSessionUser },
      { parseRoleGrants, rolesFor },
    ] = await Promise.all([
      import("@/ontology/agent-api.ts"),
      import("@/lib/auth/verify.server"),
      import("@/ontology/role-grants.ts"),
    ]);
    const grants = parseRoleGrants(process.env.ONTOLOGY_ROLE_GRANTS);
    const service = await openFileBackedService();
    return createOntologyHttpHandler(service, {
      // A signed-in user is a trader scoped to their own account rows. No
      // session (or auth not configured) -> 401; there is no dev fallback.
      // Elevated roles (ops/risk/agent) come only from server config
      // ONTOLOGY_ROLE_GRANTS="userId=ops,risk;other=agent".
      authenticate: async () => {
        const user = await getSessionUser();
        return user
          ? { id: user.id, roles: rolesFor(user.id, grants), attributes: { account_id: user.id } }
          : null;
      },
    });
  })();
  handlerPromise.catch(() => {
    handlerPromise = undefined;
  });
  return handlerPromise;
}

async function handle(request: Request): Promise<Response> {
  try {
    return await (
      await ontologyHandler()
    )(request);
  } catch {
    return new Response(
      JSON.stringify({ error: "unavailable", message: "Ontology service unavailable" }),
      {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      },
    );
  }
}

export const Route = createFileRoute("/api/ontology/$")({
  server: {
    handlers: {
      GET: ({ request }) => handle(request),
      POST: ({ request }) => handle(request),
    },
  },
});
