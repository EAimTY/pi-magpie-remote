# pi-magpie-remote

Pi extension that connects directly to a remote Magpie gateway under the `magpie` provider.

## Features

- **Remote catalog sync**: fetches `/v1/models` (supplemented by `/v1/codex/models`), persists to Pi's `models-store.json` (5-minute TTL), and mirrors `providers.magpie` into `models.json` with `apiKey: "$MAGPIE_GATEWAY_API_KEY"` for extensionless auxiliary processes (never writing plaintext secrets).
- **Web search**: Option C tool-gated native translation on capable `magpie` models, and an isolated `web_search` tool for other providers or `mode: "tool"`.
- **Remote compaction**: opt-in per-model remote Responses compaction with opaque checkpoint replay and automatic safe fallback to Pi's built-in compaction on failure, fork, or model/provider switch.

## Install

```bash
pi install npm:pi-magpie-remote
```

## Quick Start

Set your gateway endpoint (`http://` or `https://`; HTTPS or an encrypted tunnel such as Tailscale/WireGuard is recommended on untrusted networks) and API key without echoing the key or saving it in shell history, then start Pi:

```bash
export MAGPIE_GATEWAY_URL="https://magpie.example.com"
read -rsp "Magpie API key: " MAGPIE_GATEWAY_API_KEY && export MAGPIE_GATEWAY_API_KEY && echo
pi
```

Inside Pi, run `/model` and select a model from the `magpie` provider.

> **Cold start note:** On a brand-new empty agent directory without `models-store.json` or `models.json`, launching `pi --provider magpie` immediately fails CLI validation before `session_start` can sync the catalog. Start `pi` once without `--provider` to populate the catalog first.

### Credentials (`auth.json`)

Existing `magpie` credentials in `~/.pi/agent/auth.json` (or `$PI_CODING_AGENT_DIR/auth.json`) are reused automatically:

```json
{
    "magpie": {
        "type": "api_key",
        "key": "$MAGPIE_GATEWAY_API_KEY",
        "env": {
            "MAGPIE_GATEWAY_URL": "https://magpie.example.com"
        }
    }
}
```

- `key` supports `$VAR`, `${VAR}`, and `!command` templates (resolved at runtime, never written as plaintext into `models.json`).
- Setting `MAGPIE_GATEWAY_URL` and `MAGPIE_GATEWAY_API_KEY` overrides stored credentials for the current session only (never persisted). If `MAGPIE_GATEWAY_URL` points to a different gateway, set `MAGPIE_GATEWAY_API_KEY` as well.

> **Security note:** In Pi 1.12, `/login` echoes secret input on screen and after submission, and `pi auth login` does not load extensions. Do not paste API keys into `/login` or run `pi auth login magpie`.

## Optional Configuration (`magpie.json`)

Create `magpie.json` in your Pi agent directory (`~/.pi/agent/magpie.json` or `$PI_CODING_AGENT_DIR/magpie.json`) to customize web search or remote compaction. All fields are optional:

```json
{
    "webSearch": {
        "enabled": true,
        "mode": "auto",
        "model": "codex/gpt-6-luna"
    },
    "remoteCompaction": {
        "models": ["codex/*"]
    }
}
```

- `webSearch.enabled` (default `true`): set to `false` to disable web search.
- `webSearch.mode` (default `"auto"`):
    - `"auto"`: native search on capable `magpie` models (falls back to tool mode when `supportsSearchTool` is `false` and `webSearch.model` is configured); `web_search` tool on other providers.
    - `"native"`: native search on capable `magpie` models; disabled on other providers.
    - `"tool"`: `web_search` tool on all providers (on `magpie`, defaults `webSearch.model` to the active model when omitted).
- `webSearch.model` (optional on `magpie`, **required** for tool mode on non-`magpie` providers): Magpie model ID used by the `web_search` tool.
- `web_search` stays in `activeTools` as the single control plane across modes (respecting `--no-tools`, `--tools`, `--exclude-tools`, `pi.setActiveTools()`, and third-party ownership).
    - **Native mode**: translates `{ type: "function", name: "web_search" }` on the wire to `{ type: "web_search" }` only when owned by this extension and declared in the request. Sources are recorded via `magpie.web_search.sources` custom entries (no LLM context pollution; `pi -p` prints the assistant reply cleanly).
    - **Tool mode**: sends only the query in an isolated `/v1/responses` request and records helper-model spend via `kind: "web_search"` usage entries.
- `remoteCompaction.models` (default `[]`): case-sensitive glob allowlist of Magpie model IDs for remote compaction (exact IDs, `*` within a segment, `**` across segments).

## License

Dual-licensed under either of:

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT License ([LICENSE-MIT](LICENSE-MIT))

at your option.
