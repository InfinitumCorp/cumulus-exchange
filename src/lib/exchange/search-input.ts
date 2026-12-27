/** The @search payload check, kept import-free so the client bundle and node --test can both load it. */
/** Validates the @search payload: only real strings count (String() would turn an object into "[object Object]"). */
const MAX = 8000;

/** Caps to MAX UTF-16 units without leaving half of a surrogate pair at the cut. */
function cap(s: string): string {
  if (s.length <= MAX) return s;
  const code = s.charCodeAt(MAX - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? MAX - 1 : MAX);
}

export function parseSearchInput(input: unknown): { text: string; context: string } {
  const value = (input ?? {}) as { text?: unknown; context?: unknown };
  const text = typeof value.text === "string" ? cap(value.text) : "";
  if (!text.trim()) throw new Error("Write @search and a question.");
  return { text, context: typeof value.context === "string" ? cap(value.context) : "" };
}
