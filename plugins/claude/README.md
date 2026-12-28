# MarshAI Plugin for Claude Code

Command swappable CLI coding agents (**Codex**, **Antigravity**, **OpenCode**, **Cursor**, **Claude Code**) and orchestrate persistent multi-agent **Legions** from Claude Code through one Universal MCP server (`MARSHAI_HOST=claude`) and companion `/marshai` Agent Skill.

## Installation

Install directly from this plugin directory or register MarshAI via the CLI:

```bash
# Option A: Install persistently via npm and register via MarshAI setup CLI
npm install -g marshai && marshai setup --host claude

# Option B: Load this local plugin shell in Claude Code
claude --plugin-dir ./plugins/claude
```

## What's Included

- `.mcp.json`: Registers the Universal `marshai` stdio MCP server with `MARSHAI_HOST=claude`.
- `skills/marshai/`: Companion Commander → Executor orchestration skill and reference guides.

Keep synced from repository root via `pnpm sync:plugins`.
