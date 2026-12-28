# MarshAI Plugin for OpenCode

Thin OpenCode distribution shell for the Universal MarshAI MCP server (`MARSHAI_HOST=opencode`), bundling:

- `opencode.json` — Universal MarshAI MCP server pinned to `MARSHAI_HOST=opencode`.
- `.opencode/skills/marshai/` — Companion `/marshai` Agent Skill auto-discovered by OpenCode.
- `.opencode/commands/legion.md` — `/legion` multi-agent Legion orchestration command.
- `.opencode/plugins/marshai.js` — Zero-dependency OpenCode V2 plugin observing `tool.execute.after` for MarshAI background dispatches and Legions.

Keep synced from repository root via `pnpm sync:plugins`.
