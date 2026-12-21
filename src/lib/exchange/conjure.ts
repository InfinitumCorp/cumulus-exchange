import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { callConjure } from "./conjure-core";

/**
 * @conjure in Cumulus://Cloud: type "@conjure <question>" in the catalog search and press Enter.
 * The hosted Conjure service runs a live forecast over the datasets in view.
 * Needs CONJURE_URL and CONJURE_PRODUCT_KEY on the server (the key never reaches the browser).
 */
async function routes() {
  const { conjureRoutesFromEnv } = await import("../../../server/conjure/conjure.mjs");
  return conjureRoutesFromEnv(process.env, { prefix: "/conjure", source: "exchange" });
}

const call = (request: Request, user: string) => callConjure(routes, request, user);

export const startConjure = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const value = input as { text?: string; context?: string };
    // Only real strings: String() would turn an object into "[object Object]" and send that as the question.
    const text = typeof value?.text === "string" ? value.text.slice(0, 8000) : "";
    if (!text.trim()) throw new Error("Write @conjure and a question.");
    return { text, context: typeof value?.context === "string" ? value.context.slice(0, 20000) : "" };
  })
  .handler(async ({ data, context }) =>
    call(new Request("https://exchange.local/conjure", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: data.text, context: data.context, source: "exchange" }) }), context.userId),
  );

export const followConjure = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const ticket = String((input as { ticket?: string })?.ticket ?? "");
    if (!/^[\w-]+\.[\w-]+$/.test(ticket)) throw new Error("Unknown forecast.");
    return { ticket };
  })
  .handler(async ({ data, context }) => call(new Request(`https://exchange.local/conjure/${data.ticket}`), context.userId));
