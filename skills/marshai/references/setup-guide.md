# MarshAI Setup & Host Registration Guide

MarshAI is packaged as a standard **stdio MCP Server** plus a **portable Agent Skill** so **any** MCP-compatible agent can act as Commander and delegate to **any** supported CLI Executor (`codex`, `claude`, `antigravity`).

---

## 1. Build MarshAI Locally

Prerequisites:
- Node.js `>= 20`
- `pnpm` (or `npm`)
- At least one executor CLI installed and authenticated (see Section 3 below)

Build MarshAI and run one-command setup (recommended):

```bash
git clone git@github.com:CNJ-Devs/marshai.git
cd marshai
pnpm install
pnpm build

# Preview planned changes without writing files:
node dist/index.js setup --dry-run

# Initialize config, register detected hosts, link companion skill, and run doctor:
node dist/index.js setup
```

`marshai setup` options:
- `--host <list>`: target specific host(s) (`antigravity`, `codex`, `claude`, `cursor`; comma-separated or repeatable). By default, setup auto-detects installed hosts.
- `--executor <profile>`: set `defaultExecutor` during setup.
- `--strategy <name|none>`: set active strategy (default `"edd"`, custom slug, or `"none"`) and sync bundled static strategy files.
- `--dry-run`: inspect planned changes (`would_create`, `would_update`, `unchanged`) without modifying files or invoking host write commands.
- `--json`: emit a machine-readable JSON report.
- `--force`: overwrite an existing `config.json` or replace a conflicting non-symlink skill folder.
- `--skip-mcp` / `--skip-skill` / `--skip-strategy` / `--skip-doctor`: skip individual stages.

Or switch active strategy anytime:

```bash
node dist/index.js strategy show
node dist/index.js strategy use edd
node dist/index.js strategy use none
```

By default, `setup` writes `~/.config/marshai/config.json` (override root via `MARSHAI_HOME`), merges `mcpServers.marshai` into `~/.gemini/config/mcp_config.json` and `~/.cursor/mcp.json`, runs `codex mcp add` / `claude mcp add -s user`, links `~/.agents/skills/marshai` (and `~/.claude/skills/marshai` when Claude Code is detected or targeted), syncs static strategy files to `<MARSHAI_HOME>/strategies/<name>/` and initializes `<MARSHAI_HOME>/workspaces/<name>/` (leaving workspace contents untouched), and runs `doctor`. Existing non-symlink skill directories trigger a `conflict` failure unless `--force` is passed.

Or initialize and probe manually:

```bash
node dist/index.js init
node dist/index.js doctor
```

Optionally pick the default executor right at initialization or switch anytime:

```bash
node dist/index.js init --executor antigravity
# or later:
node dist/index.js config set-default claude
```

> By default, `marshai init` writes `~/.config/marshai/config.json` (override root via `MARSHAI_HOME`).

---

## 2. Register MarshAI MCP in Your Commander Host

Pick the section matching the **Commander host** you are setting up. Replace `/ABS/PATH/TO/marshai/dist/index.js` with your actual path.

> **Tip for `nvm` / GUI users**: If `node` is managed by `nvm` and not in `/usr/local/bin` or `/opt/homebrew/bin`, pass the absolute path to `node` (e.g. `$(which node)`) so GUI-launched hosts can spawn MarshAI reliably.

### Antigravity

```bash
agy mcp add marshai "$(which node)" /ABS/PATH/TO/marshai/dist/index.js
```

Or edit `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "marshai": {
      "command": "node",
      "args": ["/ABS/PATH/TO/marshai/dist/index.js"]
    }
  }
}
```

### Codex CLI

```bash
codex mcp add marshai -- "$(which node)" /ABS/PATH/TO/marshai/dist/index.js
```

### Claude Code

```bash
claude mcp add -s user marshai -- "$(which node)" /ABS/PATH/TO/marshai/dist/index.js
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "marshai": {
      "command": "node",
      "args": ["/ABS/PATH/TO/marshai/dist/index.js"]
    }
  }
}
```

---

## 3. Executor CLI Install & Auth (Help User Provision Missing Executors)

If `node dist/index.js doctor` shows that a desired executor CLI is missing or unauthenticated, use the corresponding setup steps below:

### Codex CLI (`codex`)
- **Install**:
  ```bash
  npm install -g @openai/codex
  ```
- **Authenticate**:
  ```bash
  codex login
  ```
- **Verify**: `codex --version` and a quick `codex exec --ephemeral --skip-git-repo-check -s read-only "Reply OK"`.
- **Cockpit Tools / Local Gateway Note**: Profiles using the default `codex` command inherit `~/.codex/config.toml` and `~/.codex/auth.json`. To point a profile at an isolated instance, set `env.CODEX_HOME` on that profile.

### Claude Code CLI (`claude`)
- **Install**:
  ```bash
  curl -fsSL https://claude.ai/install.sh | bash
  # or via npm: npm install -g @anthropic-ai/claude-code
  ```
- **Authenticate**: Launch `claude` interactively and run `/login` (or `claude auth`, or provide `ANTHROPIC_API_KEY`).
- **Verify**: `claude --version` and `printf 'Reply OK' | claude -p --permission-mode plan --output-format json --no-session-persistence`.

### Antigravity CLI (`agy`)
- **Install**: Install the Antigravity app/CLI and make sure `agy` is linked into `PATH` (typically via Antigravity IDE's **Install 'agy' command in PATH** or `~/.gemini/antigravity/bin`).
- **Authenticate**: Sign in via the Antigravity desktop app or `agy` login flow.
- **Model requirement**: `agy -p` requires `--model <id>` (see `agy models`). MarshAI's default `antigravity` and `antigravity-readonly` profiles pre-set `model: "gemini-4-neon-high"`.
- **Verify**: `agy --version` and `agy models`.

---

## 4. Install the Companion Skill

Install globally via the [Agent Skills CLI](https://github.com/vercel-labs/skills):

```bash
npx skills add CNJ-Devs/marshai -g
```

Or symlink `skills/marshai` from your local clone:

```bash
ln -s /ABS/PATH/TO/marshai/skills/marshai ~/.agents/skills/marshai
```

---

## 5. Customizing Multi-Executor Profiles & Routing Policy (`~/.config/marshai/config.json`)

```json
{
  "version": 1,
  "defaultExecutor": "codex",
  "defaultWaitMs": 30000,
  "defaultTimeoutMs": 600000,
  "strategy": "edd",
  "executors": {
    "codex": {
      "adapter": "codex",
      "enabled": true,
      "command": "codex",
      "effort": "high",
      "role": "Deterministic implementation & test runner",
      "tags": ["implementation", "refactor", "tests", "worktree"],
      "sandbox": "workspace-write",
      "useOutputSchema": true,
      "skipGitRepoCheck": false
    },
    "claude": {
      "adapter": "claude",
      "enabled": true,
      "command": "claude",
      "effort": "high",
      "role": "Structured reasoning & codebase edits",
      "tags": ["implementation", "architecture", "worktree"],
      "sandbox": "workspace-write",
      "useOutputSchema": true
    },
    "antigravity": {
      "adapter": "antigravity",
      "enabled": true,
      "command": "agy",
      "model": "gemini-4-neon-high",
      "effort": "high",
      "role": "Multimodal & fast repository execution",
      "tags": ["implementation", "ui", "fast"],
      "sandbox": "workspace-write",
      "useOutputSchema": true
    },
    "codex-alt-home": {
      "adapter": "codex",
      "enabled": true,
      "command": "codex",
      "sandbox": "workspace-write",
      "env": {
        "CODEX_HOME": "/Users/you/.codex-secondary"
      }
    }
  },
  "policy": {
    "allowSelfDelegation": true,
    "strategy": "Route multi-file implementation to codex (high, worktree) and audits to antigravity-readonly; allow isolated self-delegation.",
    "rules": [
      {
        "id": "deep-implementation",
        "when": "Multi-file feature work or refactors",
        "executor": "codex",
        "effort": "high",
        "worktree": true
      }
    ]
  }
}
```

> **Trust Model**: Profiles can pass arbitrary `env` and `extraArgs`, and MarshAI runs executors in any valid `cwd` you supply. See [Security & Trust Model](https://github.com/CNJ-Devs/marshai#security--trust-model) (`README.md#security--trust-model`) before enabling `danger-full-access`.
