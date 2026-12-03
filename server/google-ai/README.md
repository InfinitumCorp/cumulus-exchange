# Google free AI (Gemini API free tier)

Server-side router for the Gemini API free tier (Google AI Studio key, not Vertex, not paid).
The AI Studio project belongs to the theinfinitumcorp@gmail.com Google account.

- `GEMINI_API_KEY` (or `GOOGLE_API_KEY`): server only. Never ship it to a client; mobile and desktop apps call this server.
- Models are never hard-coded. The model list is fetched and cached for about 6 hours, then ranked:
  smart = gemini-4-*, newest Flash, newest Pro, gemma-4-31b-it, newest Flash-Lite, gemma-4-26b-a4b-it;
  fast = newest Flash-Lite, gemini-flash-lite-latest, gemma-4-26b-a4b-it, gemma-4-31b-it, newest Flash. Stable beats preview.
  TTS, image, audio, live, embedding and other non-chat models are never chosen. Leading Gemma `<thought>` blocks are stripped (also when streaming).
  Pins: `GEMINI_SMART_MODEL`, `GEMINI_FAST_MODEL`. `GEMINI_MODELS_JSON` is the fallback list if the list call fails
  (default `gemini-flash-latest`, `gemini-flash-lite-latest`).
- On 429, 403, 404, 5xx or timeout a model cools down (Retry-After honoured; a zero-quota 429, as on Pro models in the free tier, cools it for 24 h; 503 for ~60 s) and the next one is tried, then the
  existing providers (`AI_BASE_URL`, OmniRoute). `AI_PROVIDER_ORDER=google,ai,omniroute` overrides the order.
- The Gemini API does not serve Russia. A 400 "User location is not supported" cools Google for 1 hour and the
  request fails over. Nothing proxies or routes around the block.
- Do not send end-to-end-encrypted content or keys to any model. The free tier lets Google use prompts to improve its products.

Used by `@search` answers (`server/search`). The @scalvs path calls the OpenClaw gateway, which holds its own model settings.

## Any other LLM (AI_PROVIDERS_JSON)

`provider-config.mjs` validates entries, `providers.mjs` holds the `openai` and `anthropic` adapters, and `model-pool.mjs`
applies the same cool-down and failover rules as the Google router. See the "Add any LLM by config" section of the top-level README.
