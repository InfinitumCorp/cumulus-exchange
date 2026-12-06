/**
 * Ambient typing for crypto.argon2Sync, used by the vendored inf512-v1
 * reference implementation (third_party/inf512-v1/src/node.ts).
 *
 * Node >= 24.7 ships argon2 at runtime (this repo runs v26), but
 * @types/node@22 — what the repo pins — does not declare it. When the pin
 * moves past 24 these declarations become redundant overloads; Node's own
 * declared shape takes precedence in call resolution and nothing breaks.
 */
declare module "node:crypto" {
  function argon2Sync(
    algorithm: "argon2id" | "argon2i" | "argon2d",
    options: {
      message: Uint8Array;
      nonce: Uint8Array;
      parallelism?: number;
      tagLength?: number;
      memory?: number;
      passes?: number;
      version?: number;
      associatedData?: Uint8Array;
    },
  ): Buffer;
}
