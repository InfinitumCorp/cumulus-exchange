export declare const GOOGLE_AI_VERSION: string;
export declare class GoogleAiError extends Error { status: number; constructor(message: string, status: number); }
export declare function parseModelId(id: string): { id: string; family: string; version: number; size: number; preview: boolean } | null;
export declare function rankModels(body: unknown): { smart: string[]; fast: string[] };
export interface GoogleAi {
  candidates(tier?: "smart" | "fast"): Promise<string[]>;
  complete(body: Record<string, unknown>, options?: { tier?: "smart" | "fast"; signal?: AbortSignal }): Promise<Response>;
  chat(messages: { role: string; content: string }[], options?: { tier?: "smart" | "fast"; signal?: AbortSignal; [k: string]: unknown }): Promise<string>;
}
export declare function createGoogleAi(options: { apiKey: string; fetch?: typeof fetch; now?: () => number; timeoutMs?: number; smartModel?: string; fastModel?: string; fallbackModels?: string[] }): GoogleAi;
export declare function googleAiFromEnv(env?: Record<string, string | undefined>, options?: { fetch?: typeof fetch; now?: () => number }): GoogleAi | null;
export declare function chainChats<C extends (...a: never[]) => unknown>(entries: { name: string; chat: C | null }[], order?: string): C | null;
