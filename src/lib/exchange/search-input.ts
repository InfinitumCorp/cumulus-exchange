/** The @search payload check, kept import-free so the client bundle and node --test can both load it. */
/** Validates the @search payload: only real strings count (String() would turn an object into "[object Object]"). */
export function parseSearchInput(input: unknown): { text: string; context: string } {
  const value = (input ?? {}) as { text?: unknown; context?: unknown };
  const text = typeof value.text === "string" ? value.text.slice(0, 8000) : "";
  if (!text.trim()) throw new Error("Write @search and a question.");
  return { text, context: typeof value.context === "string" ? value.context.slice(0, 8000) : "" };
}
