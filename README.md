# Cumulus://Cloud

One product. Cumulus://Cloud is Cumulus Drive. The Exchange is Cumulus://Cloud.

Opt-in datasets, explicit consent, an 85% owner share, and one soulbound CDAT license per sale. The ledger in this app is a local preview of Firmament. Sovereign government workloads are the MIL edition under `cloud/mil/` (government region, deployable edge, air-gapped operation) and stay off these commercial hosts.

Signed in for the demo as `alex@cumuluscloud.app`.

`cumuluscloud.app` is the canonical domain, hosted at Cloudflare, for Cumulus://ID, Cumulus://Cloud, and Cumulus://Mail. Drive and storage are served at `drive.cumuluscloud.app`. `cloud.cumuluscloud.app` remains a Drive API host. This repository does not change DNS and does not redirect either host. See `.env.example`.

Drive storage code lives in `cloud/` and is not deployed by CI. The primary store is a local filesystem. People sign in with Cumulus://ID (OIDC issuer `https://id.cumuluscloud.app/realms/cumulus`, overridable with `CID_ISSUER`): the app shows "Sign in with Cumulus ID" and "Create a Cumulus ID" (`prompt=create`), runs authorization code + PKCE S256 + nonce as a public client (`cumulus-cloud`, or `cumulus-exchange` when `BETTER_AUTH_URL` is `https://exchange.cumuluscloud.app`; `CID_CLIENT_ID` overrides), verifies the ID token against the issuer's JWKS (signature, `iss`, `aud`, `exp`, `nonce`) and keys the user by `sub`. There is no local password. The Cumulus://ID account bar (`https://id.cumuluscloud.app/id/bar.js`, `src/components/cumulus-bar.tsx`) sits at the right of the top bar and of the `landing/` header: it shows the signed-in person from this app's session and sends Sign in and Sign out to `/login` and `/logout`, which run the same sign-in and sign-out as before. The `cloud/` Drive process verifies Cumulus://ID access tokens by default (`CUMULUS_AUTH_MODE=cid`): ES256 `at+jwt` against the JWKS, `aud` in `CID_AUDIENCES`, the verified `sub` is the tenant, and `/userinfo` confirms the session is still live; Keycloak is an opt-in mode. The free launch path is a Cloudflare Worker in front of the Supabase Edge Function, which resolves `cid` from `cumulus.identities` and does not use a project-wide Auth hook. A later swap onto the Infinitum Corp Supabase free project would be capped at 1 GB total and 50 MB per file, and that project pauses when inactive. Those are launch risks. This repo does not connect to the live project and does not apply migrations there. The operator checklist is `cloud/DEPLOY.md`.

The console lists datasets on a Leaflet map, takes a per-scope opt-in that can be revoked, and runs license offer, accept, and revoke with an integer 85/15 split. CDAT rows are soulbound. The Firmament view is a local preview ledger. When `cloud/src/dev-preview.mjs` is present, Drive upload, download, share, and delete call `/api/drive`. Otherwise the Store screen uses this app's Better Auth session, a local byte directory, and file-backed PGLite (`docs/drive-storage.md`). That session store does not replace `cloud/` or Supabase mode. The address `demo.alex@cumuluscloud.app` is a browser label, not an account and not a mailbox. No card payment runs here.

Infinitum Corporation®. The commercial console is for civilian and business cyber workloads. The MIL edition is a separate Drive process (`cloud/mil/README.md`) and does not use these public hosts.

```sh
npm install
(cd cloud && npm install)   # the Drive API that `npm run dev` mounts at /api/drive
npm run dev
```

## Add any LLM by config

Server-side AI answers (`@search`) try Google's free Gemini tier first, then any providers you list in `AI_PROVIDERS_JSON` (or a JSON file named by `AI_PROVIDERS_FILE`), then `AI_BASE_URL` and OmniRoute. No code change is needed. Each entry:

| Field | Meaning |
|---|---|
| `name` | Unique id, 1-32 letters, digits, `-` or `_`. |
| `kind` | `openai` (any OpenAI-compatible server), `anthropic` (Messages API), or `gemini`. |
| `baseUrl` | https URL (http only for localhost). Anthropic defaults to `https://api.anthropic.com/v1`. |
| `apiKeyEnv` | NAME of the env var holding the key. Literal keys are rejected, and keys are never logged. Omit for keyless local servers. |
| `smart`, `fast` | Models tried in order, or `"auto"` to discover them from the provider's `GET /models`. |
| `priority` | Lower goes first. Google is 10, `AI_BASE_URL` 100, OmniRoute 200; default 50. `AI_PROVIDER_ORDER` still overrides. |
| `headers`, `enabled` | Extra non-secret headers; `false` turns an entry off. |

A provider that fails (429, 5xx, timeout) cools down and the next model or provider is tried. A bad entry is skipped with one warning, never a crash.

```sh
# 1. An OpenAI-compatible host (Mistral; same shape for OpenRouter, Groq, Together, DeepSeek, xAI, vLLM)
MISTRAL_API_KEY=...
AI_PROVIDERS_JSON='[{"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY","smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20}]'

# 2. Anthropic (x-api-key and anthropic-version are set for you)
ANTHROPIC_API_KEY=...
AI_PROVIDERS_JSON='[{"name":"claude","kind":"anthropic","apiKeyEnv":"ANTHROPIC_API_KEY","smart":["claude-sonnet-5-5"],"fast":["claude-haiku-5-5"],"priority":30}]'

# 3. A local Ollama, no key, models discovered automatically
AI_PROVIDERS_JSON='[{"name":"ollama","kind":"openai","baseUrl":"http://localhost:11434/v1","smart":"auto","fast":"auto","priority":40}]'
```

Details: `server/google-ai/README.md`.
