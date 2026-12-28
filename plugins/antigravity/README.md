# MarshAI Plugin for Antigravity

Thin Antigravity plugin distribution shell for the Universal MarshAI MCP server (`MARSHAI_HOST=antigravity`), bundling the `/marshai` skill, brand emblem, and MCP server registration.

## Notes
- Server key is `core` so namespaced tool names (`mcp_marshai_core_<tool>`) stay safely within Antigravity's 64-character limit.
- Avoid registering both this plugin and a duplicate standalone `marshai` entry in `~/.gemini/config/mcp_config.json` at the same time.
- Keep `skills/marshai/`, `assets/logo.svg`, and `version` synced from repository root via `pnpm sync:plugins`.
