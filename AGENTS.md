# Repository Guide

## Project

- This is a TypeScript Pi extension package. Pi loads the entry declared in `pi.extensions` (`./src/index.ts`); do not add a separate build step for the extension runtime.
- Provider ID is `magpie`, connecting directly to a remote Magpie gateway over HTTPS (plain HTTP allowed only for `localhost`, `127.0.0.1`, and `[::1]`).
- All chat models use the `openai-responses` API and send requests to `/v1/responses`.
- Runtime design targets compatibility with Pi 1.12 RPC sessions and auxiliary processes where extensions may be disabled (via synchronized `models.json`).

## Commands

- Run `npm run check` for Biome and TypeScript.
- Run `npm test` for Node's built-in test runner (`node --test tests/*.test.ts`).
- Run `npm run fix` to apply Biome fixes before re-running the checks.

## TypeScript and Pi

- Use ESM and strict TypeScript settings; keep the package compatible with Node.js >= 22.19.0.
- Keep the extension entry at `./src/index.ts`.
- Do not import from `@earendil-works/pi-ai/api/*`; use public `@earendil-works/pi-ai` exports and `openAIResponsesApi()` from `@earendil-works/pi-ai/compat`.
- Pi supplies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, and `typebox`; declare them as optional `*` peer dependencies, never runtime dependencies. The SDK (`1.12.0`) is listed in `devDependencies` for type checking.
- `tsconfig.json` includes `package.json`, `src/**/*`, and `tests/**/*`.
- Do not write host-specific absolute paths into configuration, source, tests, or documentation.

## Internal Design

### Configuration (`src/config.ts`)

- Reads optional `magpie.json` from the active Pi agent directory; missing file falls back to defaults.
- Exports `MAGPIE_PROVIDER_ID`, `MAGPIE_GATEWAY_URL_ENV` (`MAGPIE_GATEWAY_URL`), `MAGPIE_GATEWAY_API_KEY_ENV` (`MAGPIE_GATEWAY_API_KEY`), and `MAGPIE_CATALOG_TTL_MS` (5 minutes).
- `webSearch.enabled`: boolean, default `true`. When `false`, disables both native search and the `web_search` tool.
- `webSearch.mode`: `"auto" | "native" | "tool"`, default `"auto"`.
- `webSearch.model`: optional non-empty Magpie model ID (e.g. `codex/gpt-6-luna`) for standalone tool-mode search.
- `remoteCompaction.models`: array of non-empty case-sensitive glob patterns (default `[]`). Supports exact IDs, single-segment `*` (`[^/]*`), and cross-segment `**` (`[\s\S]*`). Applies only to the `magpie` provider.
- `normalizeMagpieEndpoint`: requires HTTPS (except localhost), forbids query/fragment/credentials, strips trailing slashes and trailing `/v1`.

### Authentication (`src/auth.ts`)

- Reuses `auth.json` under key `magpie` (`type: "api_key"`, `key`, and `env.MAGPIE_GATEWAY_URL`).
- Supports `$VAR`, `${VAR}`, and `!command` key templates via `resolveCredentialKey`.
- Only `MAGPIE_GATEWAY_URL` and `MAGPIE_GATEWAY_API_KEY` override stored values, and only at runtime (never persisted).
- Normalized endpoint comparison guards stored-key reuse: if `MAGPIE_GATEWAY_URL` changes the endpoint, the stored key is not reused.
- Interactive `login` notifies on active runtime overrides, allows reusing the saved key when normalized endpoints match, validates credentials with `GET /v1/models` (Bearer auth) before returning, and preserves existing credentials on abort or validation failure.
- Pi 1.12 SDK caveats: interactive `/login` renders `secret` prompts using a plain echoing input and replaces the field with submitted text, and `pi auth login` creates a bare `ModelRuntime` without loading extensions (so it cannot discover `magpie`). Do not direct users to paste secrets into `/login` or to run `pi auth login magpie`.

### Model Catalog & Sync (`src/catalog.ts`, `src/index.ts`)

- Uses Pi's `FileModelsStore` (`models-store.json`) via `context.publish({ persist })` for catalog persistence (5-minute TTL `MAGPIE_CATALOG_TTL_MS`, periodic check every 60 seconds `REFRESH_CHECK_INTERVAL_MS`, 15-second timeout `REFRESH_TIMEOUT_MS`).
- Does not force network fetch on initial `session_start`; only forces on manual refresh or when the endpoint changes from a previously recorded endpoint. Retries at `REFRESH_CHECK_INTERVAL_MS` on refresh failure and aborts in-flight refresh on `session_shutdown`.
- Guards stored `model.baseUrl` comparisons with `matchesEndpoint` (never throws on corrupt stored URLs) and filters stored models to the effective endpoint (including when `MAGPIE_GATEWAY_URL` overrides without `MAGPIE_GATEWAY_API_KEY`).
- `GET /v1/models` is authoritative; `GET /v1/codex/models` supplements metadata by matching `slug` and degrades gracefully when unavailable.
- Preserves raw model IDs and syncs additions/removals, display name, context window, max output tokens, input modalities, tool support, and supported/default reasoning levels.
- `syncModelsJson()` writes `providers.magpie` into `models.json` using file locking, merge, and atomic rename, preserving other providers and user config.
- Secret protection: never write plaintext API keys to `models.json`, `models-store.json`, sessions, or logs. Always emit `apiKey: "$MAGPIE_GATEWAY_API_KEY"` in `models.json`.
- When `MAGPIE_GATEWAY_URL` overrides the stored endpoint to a different URL (or no stored endpoint exists), `canPersist` is `false`: uses `createRuntimeCatalogSource()` in memory, omits `persist`, and skips `syncModelsJson()`.
- Keep the last valid snapshot when refresh fails, returns corrupt data, or is unexpectedly empty; fail explicitly only on initial sync with no cache.

### Web Search (`src/search.ts`, `src/search-extension.ts`, `src/responses.ts`, `src/index.ts`)

- Option C (tool-gated native translation): `web_search` stays active in `activeTools` as the single unified control plane across modes (respecting `--no-tools`, `--tools`, `--exclude-tools`, `pi.setActiveTools()`, and third-party ownership).
- Mode matrix:
    - `auto`: native search on capable `magpie` models (falls back to tool mode if `supportsSearchTool === false` and a valid `webSearch.model` is configured); `web_search` tool for other providers.
    - `native`: native search on capable `magpie` models; disabled for other providers.
    - `tool`: `web_search` tool for all providers (on `magpie`, `webSearch.model` defaults to the active model ID when omitted).
- Native translation: on `magpie` in native mode (`auto`/`native`), `translateWebSearchTool` rewrites `{ type: "function", name: "web_search" }` on the wire to `{ type: "web_search" }` (plus `include: ["web_search_call.results", "web_search_call.action.sources"]` and `tool_choice`) only when `searchTool.owned === true` and the outgoing request declares `web_search`. Shared constants live in `src/search.ts` and are reused by `createWebSearchRequestBody`.
- Capability preservation: `src/index.ts` preserves `tools`, `supportsSearchTool`, and `cost` via `findCatalogModel` (working around Pi 1.12.0 stripping non-standard fields from `Model`).
- Tool mode lazily registers Pi tool `web_search` via `ensureRegistered()` (avoiding conflicts if another extension owns it), sends only the query to `webSearch.model` via an isolated `/v1/responses` request containing only native `web_search` and shared `include` fields, streams progress via `onUpdate`, omits duplicate `appendEntry`, and records helper-model spend via `pi.appendUsage({ kind: "web_search", ... })` (not `result.usage`, avoiding double-counting).
- Native mode filters `provider_stream_event` to `provider: "magpie"` and `api: "openai-responses"`, deduplicates emitted source URLs per turn (`emittedSourceUrls`), and records sources via `pi.appendEntry("magpie.web_search.sources", ...)` with `pi.registerEntryRenderer(...)` (no context pollution; `pi -p` prints the assistant reply cleanly).

### Remote Compaction (`src/compaction.ts`, `src/compaction-protocol.ts`, `src/index.ts`)

- Hooks `session_before_compact` for all providers so switching off `magpie` onto another provider still runs fallback recovery when the branch has a remote compaction entry.
- Uses `captureResponsesInput()` only inside `session_before_compact` (never on normal turns) to serialize history for `/v1/responses` with `compaction_trigger`.
- Validates returned `compaction` items (non-empty `encrypted_content`); summary-less opaque checkpoints are accepted using `REMOTE_COMPACTION_UNREADABLE_SUMMARY`.
- Records `format: "magpie-remote-compaction"` (no `version` or `tokensAfter`), checkpoint, normalized endpoint, model ID, session ID, history boundary entry ID, `tokensBefore`, and optional usage in compaction entry details.
- Stores per-session `checkpointStates` (`{ kind: "checkpoint" }` or `{ kind: "error" }`) keyed by `sessionId`.
- In `context_with_system`, verifies identity (endpoint, model, session ID, branch match), returns `{ messages: retained }` (stripping `compactionSummary`, preserving leading `system`), and passes raw `checkpoint` to `streamMagpieResponses` / `streamMagpieResponsesSimple` (decoupled from `magpie.json` parse errors).
- On unrecoverable context, stores `{ kind: "error", message }`, calls `ctx.abort()`, and throws; `stream`/`streamSimple` short-circuit immediately with an errored `AssistantMessageEventStream` when `{ kind: "error" }` is present.
- On remote failure or incompatible model/provider/gateway switches, recovers context from branch history (`recoverRemoteContext`) and falls back to Pi built-in compaction; aborts cleanly if safe recovery is impossible. Respects user abort.

## Testing

- All unit and integration tests live under `tests/*.test.ts`.
- Do not launch `pi` directly from implementation or automated checks.
- Do not send live Magpie requests; mock network boundaries in tests.
- Test suites:
    - `tests/config.test.ts`: defaults, validation, endpoint normalization, and glob matching.
    - `tests/auth.test.ts`: credential loading, `$VAR`/`!command` resolution, runtime overrides, endpoint-key isolation, login validation, and secret references.
    - `tests/catalog.test.ts`: catalog merging, codex fallback, runtime cache, locking, atomic `models.json` writes, and secret protection.
    - `tests/responses.test.ts`: Responses streaming, `web_search` tool translation, checkpoint replay, and `captureResponsesInput`.
    - `tests/search.test.ts`, `tests/search-extension.test.ts`: mode selection, SSE parsing, isolated tool execution, lazy registration, dedup, event filtering, and RPC status reporting.
    - `tests/compaction.test.ts`, `tests/compaction-protocol.test.ts`: protocol validation, checkpoint storage/replay, fallback recovery, abort handling, and branch isolation.
    - `tests/index.test.ts`: end-to-end extension wiring with mocked Pi/network boundaries.
