# MarshAI Plugin for Cursor

Thin Cursor distribution shell for the Universal MarshAI MCP server (`MARSHAI_HOST=cursor`), bundling:

- `mcp.json` — Universal MarshAI MCP server pinned to `MARSHAI_HOST=cursor` (enables native `cursor://file/...` deep-links in the MarshAI dashboard).
- `.cursor/rules/marshai.mdc` — Commander → Executor orchestration and Context Firewall rules.
- `.cursor/hooks.json` — Fast (<5ms) fail-open `beforeSubmitPrompt` / `stop` lifecycle digest hooks invoking `marshai hook cursor`.
- `skills/marshai/` + `assets/logo.svg` — Companion Commander skill and icon synced from repository SSOT.

For a persistent Activity Bar side panel inside Cursor (alongside VS Code and Windsurf), see `plugins/vscode-extension/`.

Keep synced from repository root via `pnpm sync:plugins`.
