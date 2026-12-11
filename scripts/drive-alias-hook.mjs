import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function aliasHref(specifier) {
  const base = join(root, "src", specifier.slice(2));
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, `${base}.mjs`]) {
    if (existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const href = aliasHref(specifier);
    if (href) return nextResolve(href, context);
  }
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    context.parentURL &&
    (context.parentURL.includes("/src/") || context.parentURL.includes("/third_party/"))
  ) {
    const base = fileURLToPath(new URL(specifier, context.parentURL));
    if (existsSync(base)) return nextResolve(pathToFileURL(base).href, context);
    const candidates = [`${specifier}.ts`, `${specifier}.tsx`, `${specifier}.mjs`, `${specifier}.js`];
    // Vendored TypeScript keeps compiled-style "./x.js" imports; map them back
    // to the .ts source when only that exists.
    if (specifier.endsWith(".js")) candidates.push(`${specifier.slice(0, -3)}.ts`);
    for (const candidate of candidates) {
      const withExt = new URL(candidate, context.parentURL);
      if (existsSync(fileURLToPath(withExt))) return nextResolve(withExt.href, context);
    }
  }
  return nextResolve(specifier, context);
}
