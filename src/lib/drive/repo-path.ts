import path from "node:path";

/**
 * True when `resolved` is the working directory or sits under it.
 * Windows and macOS volumes are case-insensitive by default, so the
 * comparison folds case there; Linux compares exactly.
 */
export function isInsideRepo(resolved: string, repo = path.resolve(process.cwd())): boolean {
  const fold = process.platform !== "linux";
  const a = fold ? resolved.toLowerCase() : resolved;
  const b = fold ? repo.toLowerCase() : repo;
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
