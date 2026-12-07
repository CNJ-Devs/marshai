# MarshAI

**Brain + Swappable Execution Hands** — a lightweight, ecosystem-neutral MCP server and companion Agent Skill for delegating deterministic coding tasks from any conversational "Brain" agent (Antigravity, Claude Code, Cursor, etc.) to swappable CLI "Executor" backends.

> **MarshAI** = *Marshal* (commander & serializer) + *AI*: the Brain discusses, plans, and audits diffs; the Executor writes code, runs tests, and returns structured results.

---

## Architecture

```text
  Human ──▶ Brain Agent (Antigravity / Claude Code / Cursor)
               │  1. Clarify requirements & inspect codebase
               │  2. Compile deterministic task spec
               ▼
         MarshAI MCP Server (stdio)
         ├── marshai_list / marshai_run / marshai_status
         ├── marshai_resume / marshai_review / marshai_cancel
         └── Adapter Layer (swappable via config.json)
               ├── [v1] codex       (codex exec / resume / review)
               ├── [v2] claude      (planned stub)
               └── [v2] antigravity (planned stub)
```

### Key Design Choices
- **Ecosystem-Neutral Distribution**: Distributed as a standard stdio MCP server + a portable `SKILL.md` (`skills/marshai/`) instead of locking into one vendor's plugin format. Install the Skill on any agent and it knows how to install, configure, and operate MarshAI.
- **Timeout-Safe Async Execution**: `marshai_run`, `marshai_resume`, and `marshai_review` wait up to `wait_ms` (default `30000`ms). Longer tasks seamlessly promote to background execution, returning `status: "running"` with a `task_id` for `marshai_status` polling.
- **Strict Structured Delivery**: By default, tasks enforce `schemas/task-result.schema.json` (`status`, `summary`, `changed_files`, `commands_run`, `blockers`, `next_steps`) while also capturing raw logs and `session_id` for one-call `marshai_resume` follow-ups.
- **Profile & Account Isolation**: Switch models, sandboxes (`read-only`, `workspace-write`), `extraArgs`, or `env` (such as `CODEX_HOME`) cleanly in `~/.config/marshai/config.json`.

---

## Quick Start

### 1. Install & Build

Requires **Node.js >= 20** and `pnpm`.

```bash
git clone git@github.com:CNJ-Devs/MarshAI.git
cd MarshAI
pnpm install
pnpm build
```

### 2. Initialize & Check Health

```bash
node dist/index.js init
node dist/index.js doctor
```

`init` creates `~/.config/marshai/config.json` and prints a ready-to-paste `mcpServers` config snippet.

### 3. Connect to Your Host Agent

See [`skills/marshai/references/setup-guide.md`](./skills/marshai/references/setup-guide.md) for exact configs for **Antigravity**, **Claude Code**, **Codex CLI**, and **Cursor**.

Example for Antigravity (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "marshai": {
      "command": "node",
      "args": ["/ABS/PATH/TO/MarshAI/dist/index.js"]
    }
  }
}
```

Optionally symlink the companion skill:

```bash
ln -s /ABS/PATH/TO/MarshAI/skills/marshai ~/.agents/skills/marshai
```

---

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `marshai_list` | List configured executor profiles, default executor, and optional CLI health checks |
| `marshai_run` | Dispatch a deterministic task spec to an executor (`worktree`, `sandbox`, `model`, `wait_ms`) |
| `marshai_status` | Inspect a task's status, structured result, and log tail (or list recent tasks) |
| `marshai_resume` | Resume a prior session by `task_id` (or `session_id`) with rework/follow-up instructions |
| `marshai_review` | Run an independent executor code review (`--uncommitted`, `--base`, or `--commit`) |
| `marshai_cancel` | Terminate a running background task cleanly (`SIGTERM` → `SIGKILL`) |

---

## CLI Subcommands

```bash
marshai [serve]                # Start stdio MCP server (default)
marshai init [--force]         # Create ~/.config/marshai/config.json
marshai doctor                 # Check runtime, config, and executor CLIs
marshai config show            # Print current configuration
marshai config set-default <p> # Switch defaultExecutor profile
```

---

## Extending with New Executors

1. Implement `ExecutorAdapter` (`src/types.ts`) in `src/adapters/<name>.ts`.
2. Register it in `src/adapters/index.ts`.
3. Add `"<name>"` to `AdapterKindSchema` in `src/config.ts` and `AdapterKind` in `src/types.ts`.
4. Add a profile entry in `~/.config/marshai/config.json`.

---

## Development

```bash
pnpm typecheck
pnpm build
pnpm test
```

## License

[MIT](./LICENSE) © CNJ-Devs
