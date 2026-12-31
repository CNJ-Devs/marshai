<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg" />
    <img alt="MarshAI" src="./assets/logo-light.svg" width="260" />
  </picture>

  <p>
    <strong>Command swappable CLI coding agents through one MCP server and companion Agent Skill.</strong>
  </p>

![Node 20.19+](https://img.shields.io/badge/node-20.19%2B-111111?logo=nodedotjs&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-111111?logo=typescript&logoColor=white) ![MCP](https://img.shields.io/badge/MCP-stdio-4338CA) ![Agent Skill](https://img.shields.io/badge/Agent_Skill-SKILL.md-111111) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

**[Quick Start](#quick-start)** &nbsp;·&nbsp; **[Architecture](#architecture--workflow)** &nbsp;·&nbsp; **[MCP Tools](#mcp-tools)** &nbsp;·&nbsp; **[Adapters & Profiles](#adapters--profiles)** &nbsp;·&nbsp; **[Skill SOP](./skills/marshai/SKILL.md)**

</div>

---

**MarshAI** (*Marshal* + *AI*) turns any coding agent into a **Commander** that plans, writes deterministic specs, and audits diffs while delegating implementation, tests, and reviews to swappable CLI **Executors**.

Choose a Commander host with `marshai setup --host <antigravity|codex|claude|cursor|opencode>`. Select an executor through `defaultExecutor` or `policy.rules` in `~/.config/marshai/config.json`, or pass `executor` on a single call. For example, an Antigravity Commander can delegate implementation and tests to Codex, OpenCode, Cursor Agent, or a custom CLI.

> [!TIP]
> **Fastest way to install — copy and paste this prompt directly to your AI coding agent:**
>
> ```text
> Install MarshAI from https://github.com/CNJ-Devs/marshai (or my local clone if present). Read README.md and skills/marshai/SKILL.md + skills/marshai/references/setup-guide.md first. Build the project, preview with `node dist/index.js setup --dry-run` and check available executor CLIs with `node dist/index.js doctor`, ask me which executor(s) to set as default (help install/auth any missing CLI if needed), run `node dist/index.js setup` (passing `--executor <profile>`) to initialize config, register the MarshAI stdio MCP server for my host(s), and link the companion skill, then verify connectivity before reporting back.
> ```

---

## Why MarshAI?

| Concern | Commander Agent (Antigravity / Claude / Cursor) | Swappable Executor via MarshAI (Codex CLI, …) |
| :--- | :--- | :--- |
| **Strength** | Clarifying intent, exploring architecture, weighing trade-offs | Deterministic edits, running tests, fixing build errors |
| **Context** | Holds product context, design decisions, and review checklist | Receives a compiled 5-part spec without chat noise |
| **Delivery** | Audits `git status`, `git diff`, and test claims independently | Returns strict structured JSON (`status`, `changed_files`, `commands_run`) |

### Key Capabilities
- **Clean Core Mechanism vs. Pluggable Strategy Packs**: MarshAI Core handles pure orchestration plumbing (MCP tools, adapters, `worktree` isolation, recursion guards, structured schemas, and objective `git_snapshot` facts). Optional agent-facing strategies live under `strategies/<name>/` (defaulting to [`edd`](./strategies/edd/STRATEGY.md) — Evaluation-Driven Development, which pairs with [`CNJ-Devs/trust-gates`](https://github.com/CNJ-Devs/trust-gates)) with isolated per-strategy runtime directories under `<MARSHAI_HOME>/workspaces/<name>/`. Set `strategy: "none"` anytime for pure Core mode.
- **Ecosystem-Neutral Distribution**: Packaged as a standard **stdio MCP server**, a portable Core [`SKILL.md`](./skills/marshai/SKILL.md), and optional standalone strategy packs (`strategies/`) instead of tying into a single vendor's plugin format.
- **Policy-Driven Roster & Isolated Self-Delegation**: Configure multiple specialist executors with `role`, `tags`, `model`, and `effort` alongside persistent routing `policy` rules — and even dispatch to an isolated worker session of the Commander's own backing CLI without polluting planning context.
- **Zero-Polling Background Wake-Up & Progress Heartbeats**: Calls wait up to `wait_ms` (default `30000`ms) while streaming zero-token MCP `notifications/progress` heartbeats. Longer jobs return `status: "running"` with a `task_id` — either await one or many tasks with zero LLM polling via `marshai wait <task_id...> [--any]` in a background shell, or block cleanly with `marshai_status(task_id, wait_ms)`. Clean structured completions omit redundant log tails to save context tokens.
- **One-Call Rework & Review**: Captures `session_id` per task so `marshai_resume(task_id, prompt)` continues directly in the executor's original context (inheriting the parent task's `model`, `effort`, and `useOutputSchema` unless overridden), and `marshai_review` runs automated diff audits.
- **No Artificial Timeout Ceiling**: `defaultTimeoutMs` defaults to `0` (unlimited) and default profiles leave `effort` unset so MarshAI respects each CLI's native defaults; pass per-call `timeout_ms` or run `marshai config set-timeout <ms>` whenever you want a hard cap.
- **Swappable Profiles & Account Isolation**: Switch adapters, models, effort levels, sandboxes, `extraArgs`, or `env` (such as separate `CODEX_HOME` directories or local gateways) in `~/.config/marshai/config.json`.

---

## Quick Start

Prerequisites: **Node.js >= 20.19**, **`pnpm`**, and at least one authenticated executor CLI (e.g. `codex`).

### Option A: Skill-First (Recommended)

Install the companion skill with the [Agent Skills CLI](https://github.com/vercel-labs/skills) so any supported agent knows how to bootstrap the MCP server and follow the Commander → Executor SOP:

```bash
npx skills add CNJ-Devs/marshai -g
```

Or symlink the skill from a local clone:

```bash
ln -s /ABS/PATH/TO/marshai/skills/marshai ~/.agents/skills/marshai
```

Once the skill is installed, ask your agent to set up MarshAI — it reads [`skills/marshai/SKILL.md`](./skills/marshai/SKILL.md) and [`skills/marshai/references/setup-guide.md`](./skills/marshai/references/setup-guide.md) to handle building, `init`, `doctor`, and MCP registration.

### Option B: Global npm Install

```bash
npm install -g marshai
marshai setup --dry-run
marshai setup
```

### Option C: Build & One-Command Setup

```bash
git clone https://github.com/CNJ-Devs/marshai.git
cd marshai
pnpm install
pnpm build

# Preview what setup will configure, then apply in one command:
node dist/index.js setup --dry-run
node dist/index.js setup
```

`marshai setup` initializes `~/.config/marshai/config.json` (defaulting `strategy` to `"edd"`), detects installed hosts (**Antigravity**, **Codex CLI**, **Claude Code**, **Cursor**, **OpenCode**) and registers the stdio MCP server using absolute Node/entrypoint paths, links `~/.agents/skills/marshai` (plus `~/.claude/skills/marshai` when Claude Code is detected or targeted), syncs static strategy files into `<MARSHAI_HOME>/strategies/<name>/` while ensuring an isolated `<MARSHAI_HOME>/workspaces/<name>/`, and runs `doctor`.

Useful flags: `--host <antigravity,codex,claude,cursor,opencode>`, `--executor <profile>`, `--strategy <edd|custom|none>`, `--force`, `--json`, `--skip-mcp`, `--skip-skill`, `--skip-strategy`, `--skip-doctor`.

For manual registration, follow the [host-specific commands and configuration examples](./skills/marshai/references/setup-guide.md#2-register-marshai-mcp-in-your-commander-host).

### Option D: One-Click IDE Install & Platform Plugin Shells

MarshAI follows a **Universal MCP + Thin Platform Plugin Shell** family model (`plugins/`): every platform shell launches the same Universal MCP server with `MARSHAI_HOST=<host>` so MarshAI activates host-native affordances while falling back cleanly to standard MCP primitives everywhere else.

- **Install in Cursor (one-click)**: [Add MarshAI to Cursor](https://cursor.com/en/install-mcp?name=marshai&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm1hcnNoYWkiXSwiZW52Ijp7Ik1BUlNIQUlfSE9TVCI6ImN1cnNvciJ9fQ%3D%3D)
- **Install in VS Code (one-click)**: [Add MarshAI to VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522marshai%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522marshai%2522%255D%252C%2522env%2522%253A%257B%2522MARSHAI_HOST%2522%253A%2522vscode%2522%257D%257D)

| Platform Shell | Path | Manifest & MCP Config | `MARSHAI_HOST` |
| :--- | :--- | :--- | :--- |
| **Antigravity** | [`plugins/antigravity/`](./plugins/antigravity/) | `plugin.json`, `mcp_config.json` | `antigravity` |
| **OpenAI Codex** | [`plugins/codex/`](./plugins/codex/) | `.codex-plugin/plugin.json`, `.mcp.json` | `codex` |
| **Claude Code** | [`plugins/claude/`](./plugins/claude/) | `.claude-plugin/plugin.json`, `.mcp.json` | `claude` |
| **OpenCode** | [`plugins/opencode/`](./plugins/opencode/) | `package.json`, `opencode.json`, `.opencode/skills/` | `opencode` |
| **Cursor** | [`plugins/cursor/`](./plugins/cursor/) | `.cursor-plugin/plugin.json`, `mcp.json` | `cursor` |
| **VS Code / Cursor / Windsurf** | [`plugins/vscode-extension/`](./plugins/vscode-extension/) | `package.json` (Activity Bar dashboard extension) | auto (`vscode`/`cursor`/`windsurf`) |

All shells stay single-source-of-truth synced from `skills/marshai/`, `assets/icon-dark.svg`, and `package.json` via `pnpm sync:plugins`.

For the Codex Desktop sidebar, run `marshai setup --host codex --plugin` with a Codex CLI that supports `codex plugin add`, then restart Codex. Setup installs the bundled plugin through the local `marshai-local` marketplace. A standalone `marshai` entry takes precedence. If migrating from standalone setup, review it with `codex mcp get marshai --json` and remove the old entry with `codex mcp remove marshai` after installation. To switch back, run `codex plugin remove marshai@marshai-local`, `codex plugin marketplace remove marshai-local`, then `marshai setup --host codex`.

---

## Architecture & Workflow

```text
  User ──▶ Commander Agent (Antigravity / Claude Code / Cursor)
              │  1. Clarify requirements & inspect codebase
              │  2. Compile deterministic 5-part task spec
              ▼
        MarshAI MCP Server (stdio)
        ├── marshai_list / marshai_run / marshai_status
        ├── marshai_resume / marshai_review / marshai_cancel
        ├── marshai_dashboard / marshai_mission / marshai_wargame / marshai_board
        └── Swappable Adapter Layer (config.json)
              ├── codex        codex exec / exec resume / read-only exec
              ├── claude       claude -p / --resume / --json-schema
              ├── antigravity  agy -p / --resume / --json-schema
              ├── opencode     opencode run
              ├── cursor       cursor-agent / agent / grok -p
              └── custom       configured CLI templates
```

1. **Spec**: Commander inspects the repository and uses the five headings in the [task spec template](./skills/marshai/references/task-spec.md) — **Goal**, **Target Files & References**, **Constraints & Non-goals**, **Verification**, and **Escalation Rule**.
2. **Dispatch**: Calls `marshai_run`. With `worktree: true`, MarshAI creates a detached Git checkout of `base_ref` (defaulting to the caller’s HEAD) under `<MARSHAI_HOME>/worktrees/<task_id>` and passes it as `cwd` to any adapter, including custom ones. Leave Git location overrides such as `GIT_DIR` out of the profile’s `env`. Resuming by task ID reuses the verified checkout.
3. **Audit**: Commander inspects `git status`, `git diff`, and objective `git_snapshot` facts in the verified `worktree_path` for isolated tasks and in `cwd` for ordinary tasks (applying the active strategy's checks such as `edd` + `CNJ-Devs/trust-gates` when enabled). A `worktree_path_verified: false` signal requires locating the execution checkout manually before accepting edits.
4. **Iterate / Review**: Calls `marshai_resume` with `task_id` for targeted fixes, and `marshai_review` for a second-pass diff check.

A managed checkout stays leased while its task runs in the background. If an agent holds the lease, wait for its task to finish or cancel it before retrying. Use separate worktrees for parallel edits. Even `marshai worktree clean --force` preserves active leases and Git index locks.

For files that Git leaves out, list literal repository-relative paths in `.worktreeinclude`, one per line. Blank lines and lines starting with `#` are ignored. Files and directory trees are copied into new worktrees before the executor starts. Symlinks, traversal, absolute paths, and Git metadata are rejected.

To run commands during warm-up, add `.marshai/setup.json` and inspect it with `marshai trust --status`. For example, `{"setup":["node scripts/setup.mjs"],"copy":["local.env"],"basePort":4100}` copies an additional file and runs a script after approval. Use `marshai trust` in the source repository to approve the displayed SHA-256 digest. Changes to the JSON or directly referenced local files require fresh approval. Keep scripts in Git or include them in `copy` so the checkout has the approved bytes. Unapproved setup is skipped with a `worktree_setup` warning.

Setup runs with host permissions before the executor sandbox starts. Review dependencies and external programs separately. String commands use literal arguments with optional quotes. For per-command overrides use `{"command":"node","args":["init.mjs"],"cwd":"scripts","env":{"MODE":"dev"}}`. Each command has a 60-second limit. Top-level `env` supplies non-secret defaults. Setup and executor receive `MARSHAI_WORKTREE_ID` (task ID), `MARSHAI_SLOT` (lowest available slot) and `PORT` (base port plus 10 per slot, starting at 3100 unless configured). An explicit caller port takes precedence.

On POSIX hosts that allow detached processes, each stdio task has its own supervisor. After a host restart or rebuild, use the original task ID with `marshai_status`, `marshai wait`, or `marshai_cancel`. If a crash interrupted a saved session, inspect the partial work before calling `marshai_resume` on a `recoverable: true` result. When detaching is unavailable, tasks run in the server and can end on shutdown.

---

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `marshai_list` | List configured executor profiles (`role`, `tags`, `model`, `effort`), persistent routing `policy`, active `strategy` & isolated `workspace_path`, default executor, optional auth-aware CLI health checks (`ready`, `needs_auth`, `unavailable`), and optional deduplicated live CLI model discovery (`include_models: true`) |
| `marshai_run` | Dispatch a deterministic task spec (`cwd`, `prompt`, `executor`, `model`, `effort`, `worktree`, `sandbox`, `wait_ms`); returns verified `worktree_path` and objective `git_snapshot` facts |
| `marshai_status` | Check a `task_id`'s status, structured result, and log tail — optionally waiting up to `wait_ms` for completion — or list recent tasks (omits `log_tail` and `raw_last_message` on clean structured completions unless `tail_lines` / `include_raw` is set) |
| `marshai_resume` | Resume a prior session by `task_id` (or `session_id`) with rework instructions (`executor` overrides must match the parent adapter and session-isolation env) |
| `marshai_review` | Run an independent executor code review (`--uncommitted`, `--base`, or `--commit`, optional `model` / `effort`) |
| `marshai_cancel` | Terminate a running background task (`SIGTERM` → `SIGKILL`) |
| `marshai_dashboard` | Open or focus the live MarshAI visual dashboard MCP App (side-pane & global entrypoints; task timeline, structured/Markdown output, worktree diff, live cross-executor quotas, and executor health) |
| `marshai_mission` | Coordinate persistent multi-agent missions with a Legion (concurrent shard groups, fork, cross-adapter model switch with handoff, live model health, channels, plans, active stall detection, overview) |
| `marshai_wargame` | Run one goal from a common Git commit in separate worktrees. Compare candidate facts with `matrix`, request a blind read-only verdict with `judge`, send private feedback with `revise`, then `promote` or `dismiss` by codename. Candidates see only their own, coordinator and system Board posts. |
| `marshai_board` | Post, read, or event-driven wait (with MCP progress heartbeats, plus `marshai legion wait` CLI for zero-token wakeup) on a legion's append-only message board (`@member`, `@all`, `@#channel`, `#seq`, `[done]`/`[checkpoint]`/`[stall]`/`[quota]`, `Screenshot:` refs); exempt from executor depth limits for worker collaboration |

For a Mission worker, pass `legion_id` and `name` to `marshai_mission`. Use `steer` with an `instruction` to redirect a running task, or `take_over` to pause for human edits and reserve its managed checkout. Confirmation, sign-in and workspace trust prompts put the worker in `waiting_for_human`. Check `overview` for the requested action, then use `resume_takeover` with an optional reply in `instruction`. Set `continue_run: false` to release the worker without starting another run.

---

## Pluggable Strategies & Isolated Workspaces

MarshAI Core is 100% strategy-agnostic orchestration plumbing. Strategies are optional, agent-facing resources separated strictly from runtime state:

```text
<MARSHAI_HOME>/
├── config.json          # Executors, routing policy, active `strategy` ("edd" | "none" | <custom>)
├── tasks/               # Core task metadata & logs
├── profiles/            # Default location for opt-in isolated executor accounts
├── legions/<legion_id>/ # Persistent metadata, members, board.jsonl, plans and optional DAG or Wargame state
├── worktrees/           # Managed detached and branch checkouts
├── strategies/          # Static strategy definitions (safe to overwrite on upgrade)
│   └── edd/             # Bundled Evaluation-Driven Development strategy (`STRATEGY.md`)
└── workspaces/          # Dynamic, isolated per-strategy writable directories (never touched by upgrades)
    └── edd/
```

- **Pure Core Mode (`none`)**: Switching to `"none"` omits any methodology opinion and exposes pure delegation (`marshai strategy use none`).
- **Default Bundled Strategy ([`strategies/edd/STRATEGY.md`](./strategies/edd/STRATEGY.md))**: Ships Evaluation-Driven Development guidance with signal-driven two-stage plateau stopping, stratified 3-layer verification, and [`CNJ-Devs/trust-gates`](https://github.com/CNJ-Devs/trust-gates) delegation rather than embedding domain gate code inside MarshAI Core.
- Manage active strategy selection anytime via CLI:

```bash
node dist/index.js strategy show
node dist/index.js strategy list
node dist/index.js strategy use edd
node dist/index.js strategy use none
```

---

## Routing Policy & Self-Delegation

MarshAI lets you persist your team/personal orchestration preferences in `~/.config/marshai/config.json` under `policy` and inspect them via `marshai_list`:

- **`policy.strategy` & `policy.rules`**: Declare which executor profile, `model`, `effort`, and `worktree` setting fits each task kind. For example, route `deep-implementation` to `codex` with `effort: "high"` and `worktree: true`. Check the [adapter limits](#adapters--profiles) before switching profiles.
- **`policy.allowSelfDelegation`**: When `true`, a Commander can also dispatch to a fresh, isolated session of its *own* backing CLI (e.g. Antigravity Commander spawning `agy -p`, or Codex Commander spawning `codex exec`) rather than mutating code inside its planning conversation.
- **Worker Identity & Recursion Guard**: Every dispatched task injects `MARSHAI_ROLE=executor`, `MARSHAI_TASK_ID`, `MARSHAI_DEPTH`, and a `[MarshAI Executor Context: ...]` prompt header, and `marshai_list` surfaces the caller's `session` (`role`, `depth`, `max_depth`, `task_id`). Nested `marshai_run` / `marshai_resume` / `marshai_review` calls are blocked at `MARSHAI_MAX_DEPTH` (default `1`) to prevent self-delegation loops.

Manage rules directly from the CLI:

```bash
node dist/index.js policy show
node dist/index.js policy set-rule ui-polish --when "UI & CSS refinements" --executor antigravity --effort medium
node dist/index.js policy self-delegation on
```

---

## Adapters & Profiles

Set `effort` in a routing rule, profile, or task override to `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, or `persistent`. Codex, Claude Code, and Antigravity share the first four levels. Codex accepts `ultra` and `persistent` and rejects `max`. Claude Code and Antigravity accept `max` and reject `ultra` and `persistent`.

| Adapter | Status | Backing CLI | Notes |
| :--- | :--- | :--- | :--- |
| `codex` | Available | `codex` | `exec`, `resume`, read-only review, [structured output](./schemas/task-result.schema.json) via `--output-schema`, effort via `model_reasoning_effort` |
| `claude` | Available | `claude` | `-p`, `--resume`, `--no-session-persistence`, `--permission-mode` (`plan` / `auto` / `bypassPermissions`), `--effort`, `--json-schema`. Reviews use plan mode. `skip_git_repo_check` has no effect. |
| `antigravity` | Available | `agy` | `-p`, `--resume`, `--mode` (`plan` / `auto --sandbox` / `auto`), `--effort` (elided when model embeds a matching tier suffix), `--json-schema`, `--model`. Reviews use plan mode. Rejects `ephemeral: true`. |
| `opencode` | Available | `opencode` | `run --format json`, `--agent build/plan`, `--auto` (v2) / `--standalone` (isolated v2), `-s` resume, `-m` model. OpenCode v2 encodes effort as `provider/model#variant` (requiring a model); v1 forwards `--variant`. |
| `cursor` | Available | `cursor-agent` / `agent` / `grok` | Cursor / Grok Build CLI (`-p --output-format stream-json`). Unified `grok 2.0` uses `--cwd`, `--permission-mode` (`plan` / `auto` / `bypassPermissions`), `--sandbox`, `--reasoning-effort`, `--include-partial-messages`; legacy `cursor-agent` uses `--trust --workspace`, `--mode plan`, `--sandbox`, `--force` (and silently ignores `effort` when unsupported). Resolves `cursor-agent` → `agent` → `grok` and accepts `CURSOR_API_KEY`, `GROK_BUILD_API_KEY`, or `XAI_API_KEY`. |
| `custom` | Available | Any CLI | Declarative `runArgs`/`resumeArgs`/`reviewArgs` placeholder templates (`{{prompt}}`, `{{cwd}}`, `{{model}}`, `{{effort}}`, `{{session_id}}`) + runtime `registerAdapter()` |

To configure executor profiles and routing rules in `~/.config/marshai/config.json`, see the [multi-profile configuration example](./skills/marshai/references/setup-guide.md#5-customizing-multi-executor-profiles--routing-policy-configmarshaiconfigjson).

### Isolated accounts

Omitting `trustProfile` keeps the existing `host-workspace` behavior. To use two Codex accounts, add these entries under `executors` in `config.json`.

```json
{
  "codex-a": { "adapter": "codex", "command": "codex", "enabled": true, "trustProfile": "isolated-app" },
  "codex-b": { "adapter": "codex", "command": "codex", "enabled": true, "trustProfile": "isolated-app" }
}
```

Run `marshai doctor --sign-in codex-a` and repeat for `codex-b`. Check each profile with `marshai_list(check_health: true)`. Quota details depend on the provider. Use one account per directory. Each `profileDir` defaults to `profiles/<executor>` under `MARSHAI_HOME` and must stay inside that home without symlinks or overlap. Resume with the original `task_id`. Signing in blocks new tasks for that account and invalidates earlier bindings, even if login fails. If the doctor process is killed, confirm the login process has stopped, then rename `.marshai-login.pending` to `.marshai-login` inside the profile directory before retrying.

Exogent replaces the host environment and disables global MCP discovery. Use `envAllowlist` for additional inherited variable names, `env` for explicit overrides and `mcpServers` for explicit stdio or HTTP mounts on supported transports. Treat these settings as grants to every task selecting that profile, including reviews. Keep credentials out of config and command arguments. Custom commands and ACP wrappers must honor the isolated environment. This isolates application state only. Use a separate sandbox for filesystem or network containment. Cursor on macOS requires a separate Keychain and fails closed.

After a quota failure, request `failover: true` on Mission `switch_model` or Wargame `revise` to select a ready isolated sibling with matching command, adapter, sandbox and MCP mounts. Use `executor` instead to choose a specific profile. An account switch starts a fresh session. Wargame revisions retain the candidate checkout, and games with isolated candidates require isolated judges.

---

## CLI Subcommands

Run via `node dist/index.js <command>` (or `marshai <command>` after `pnpm link --global`):

```bash
marshai [serve] [--dashboard-only]        # Start stdio MCP server (default)
marshai ui [--port <n>] [--open] [--interactive]  # Loopback dashboard, read-only by default. --interactive enables Legion actions.
marshai setup [options]                  # Init config, register host MCPs, link skill, and run doctor
marshai init [--force] [--executor <p>]  # Create ~/.config/marshai/config.json
marshai doctor [--sign-in <profile>]     # Check runtime, config, and executor CLI auth/install status (`ready` / `needs_auth` / `unavailable`), or sign in to an isolated profile
marshai wait <task_id...> [--any]        # Wait without polling via fs.watch and print compact JSON on completion (unlimited by default; pass --timeout-ms to cap)
marshai steer <task_id> <instruction> [--wait-ms <ms>] [--timeout-ms <ms>]  # Redirect a running task in its checkout
marshai takeover <task_id> [--reason <text>]  # Pause for human edits and reserve the managed checkout
marshai takeover status [task_id]         # Inspect one takeover or list active holds
marshai takeover resume <task_id> [instruction] [--no-continue]  # Use --no-continue to release without relaunching
marshai legion wait <legion_id> [--since <seq>] [--channel <name>] [--mentions-only] [--mention <member>] [--timeout-ms <ms>]
marshai hook <antigravity|codex|claude|cursor>  # Evaluate a host lifecycle hook payload from stdin
marshai config show                      # Print active configuration
marshai config set-default <profile>     # Switch defaultExecutor profile
marshai config set-timeout <ms>          # Set defaultTimeoutMs (0 = unlimited, or >= 1000)
marshai config enable <profile>          # Enable an executor profile
marshai config disable <profile>         # Disable an executor profile
marshai policy [show]                    # Print active routing policy
marshai policy set-strategy <text>       # Update routing policy strategy
marshai policy self-delegation <on|off>  # Toggle isolated self-delegation
marshai policy set-rule <id> ...         # Add or update a routing rule
marshai policy remove-rule <id>          # Remove a routing rule
marshai strategy [show]                  # Print active strategy & workspace paths
marshai strategy list                    # List installed and bundled strategies
marshai strategy use <name|none>         # Switch active strategy (or disable with none)
marshai trust [repoPath] [--status | --revoke]  # Approve, inspect, or revoke worktree setup
marshai worktree [list] [--json]         # List managed worktrees and cleanup safety status
marshai worktree preview <task_id> [--json]  # Inspect dirty files, conflicts, and the preview hash
marshai worktree promote <task_id> --mode <merge|pr> --preview-hash <sha256> --yes  # Merge locally or push a PR branch
marshai worktree clean [options]         # Safely remove completed/stale managed worktrees
marshai stats [options]                  # Summarize local task success rate, duration, tokens, and review blockers
```

If native steering is unavailable, MarshAI interrupts the task and resumes its session or starts a fresh run in the same checkout. Follow the task ID returned by `marshai steer`.

For Board notifications, use `marshai legion wait <legion_id> --since <seq>` with the last seen sequence to include posts that arrived between waits. Without a sequence it waits for new posts from now on.

---

## Extending with New Adapters

1. Implement `ExecutorAdapter` ([`src/types.ts`](./src/types.ts)) in `src/adapters/<name>.ts`.
2. Register it in [`src/adapters/index.ts`](./src/adapters/index.ts).
3. Add `"<name>"` to `AdapterKind` ([`src/types.ts`](./src/types.ts)) and `AdapterKindSchema` ([`src/config.ts`](./src/config.ts)).
4. Add a profile entry in `~/.config/marshai/config.json`.

---

## Security & Trust Model

MarshAI is a local developer MCP server designed for **trusted local hosts**, not a sandboxed multi-tenant service.

- **Trusted Host Assumption**: MarshAI spawns configured CLI binaries under your local OS user permissions. Attach it only to trusted Commander hosts (never expose it to untrusted MCP clients).
- **Working Directory (`cwd`)**: MarshAI validates that `cwd` exists and is a directory (`assertValidCwd`), without enforcing a path allowlist.
- **Sandbox & Permission Modes**:
  - `read-only`: Maps to Codex `-s read-only` (sandbox policy for model-generated shell commands), Claude `--permission-mode plan`, Antigravity `--mode plan`, OpenCode `--agent plan`, and Cursor / Grok Build `--permission-mode plan` (grok 2.0) / `--mode plan` (legacy `cursor-agent`).
  - `workspace-write`: Maps to Codex `-s workspace-write`, Claude `--permission-mode auto`, Antigravity `--mode auto --sandbox`, OpenCode `--agent build --auto` (v2), and Cursor / Grok Build `--permission-mode auto --sandbox enabled` (grok 2.0) / `--sandbox enabled --force --trust` (legacy `cursor-agent`).
  - `danger-full-access`: Maps to Codex `-s danger-full-access` (disables Codex command sandboxing), Claude `--permission-mode bypassPermissions` (bypasses permission prompts), Antigravity `--mode auto`, and Cursor / Grok Build `--permission-mode bypassPermissions --sandbox disabled` (grok 2.0) / `--sandbox disabled --force --trust` (legacy `cursor-agent`). Use only in trusted or externally isolated environments.
- **Profile `env` and `extraArgs`**: Profiles in `~/.config/marshai/config.json` can supply arbitrary environment variables (`env`) and CLI arguments (`extraArgs`); treat `config.json` as trusted executable configuration.
- **Recursion Guard**: MarshAI stamps spawned executor processes with `MARSHAI_ROLE=executor`, `MARSHAI_TASK_ID`, and `MARSHAI_DEPTH` (overriding profile `env` on those keys) and blocks nested delegation when `MARSHAI_DEPTH >= MARSHAI_MAX_DEPTH` (default `1`).
- **Strategy & Workspace Isolation**: Strategy definitions live under `<MARSHAI_HOME>/strategies/<name>/`, separate from mutable strategy artifacts under `<MARSHAI_HOME>/workspaces/<name>/`. Keeping `<MARSHAI_HOME>` in its default user-config location keeps target repositories clean and prevents `workspace-write` executors scoped to repository `cwd` from modifying `<MARSHAI_HOME>/workspaces/<name>/` (never place `MARSHAI_HOME` inside a target repository).
- **Objective Execution Facts**: MarshAI verifies managed `worktree_path` ownership (`worktree_path_verified`) and captures objective `git_snapshot` (`base_commit`, `head_commit`, `has_uncommitted_changes`) without embedding domain gate policy inside Core. When enabled, strategies such as [`edd`](./strategies/edd/STRATEGY.md) direct the Commander to run external deterministic verification tools such as [`CNJ-Devs/trust-gates`](https://github.com/CNJ-Devs/trust-gates).

---

## Development

Run the full 4-layer verification gate (static contract checks, typecheck, build, dist integrity, unit/compatibility tests, and built-artifact `stdio` MCP E2E with a git-bound receipt):

```bash
pnpm verify
```

Or run individual checks:

```bash
pnpm check:static
pnpm typecheck
pnpm build
pnpm test
pnpm test:e2e
```

## License

[MIT](./LICENSE) © CNJ-Devs
