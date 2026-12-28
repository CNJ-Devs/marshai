# MarshAI Plugin for OpenAI Codex

Thin Codex plugin distribution shell for the Universal MarshAI MCP server (`MARSHAI_HOST=codex`), bundling:

- `.mcp.json` — Universal MarshAI MCP server pinned to `MARSHAI_HOST=codex` (emits dual-mode SEP-1865 + OpenAI Apps SDK widget metadata by default; opt out via `hostFeatures.openaiWidgetMeta: false` for strict custom `wire_api="responses"` gateways).
- `hooks.json` + `hooks/codex-hook.mjs` — Fast (<5ms) fail-open `UserPromptSubmit` / `Stop` lifecycle digest hooks surfacing completed background tasks and unread `@coordinator` Legion board updates.
- `skills/marshai/` + `assets/logo.svg` — Companion Commander skill and icon synced from repository SSOT.

For asynchronous Codex App Server wakeup turns, set `MARSHAI_CODEX_APP_SERVER_URL` (loopback `http://127.0.0.1:...` or `ws://127.0.0.1:...`) alongside `CODEX_THREAD_ID`.

Keep synced from repository root via `pnpm sync:plugins`.
