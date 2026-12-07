# MarshAI Setup & Host Registration Guide

MarshAI is packaged as a standard **stdio MCP Server** plus a **portable Agent Skill** so it works across Antigravity, Claude Code, Codex CLI, Cursor, and any other MCP-compatible host.

## 1. Build MarshAI Locally

Prerequisites:
- Node.js `>= 20`
- `pnpm` (or `npm`)
- At least one supported executor CLI installed and authenticated (e.g. `codex` CLI)

```bash
git clone git@github.com:CNJ-Devs/MarshAI.git
cd MarshAI
pnpm install
pnpm build
```

Initialize configuration and verify environment health:

```bash
node dist/index.js init
node dist/index.js doctor
```

> By default, `marshai init` writes `~/.config/marshai/config.json` (override root via `MARSHAI_HOME`).

---

## 2. Register MarshAI MCP in Your Host Agent

Replace `/ABS/PATH/TO/MarshAI/dist/index.js` with your actual absolute path.

### Antigravity (`~/.gemini/config/mcp_config.json`)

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

### Claude Code

```bash
claude mcp add marshai -- node /ABS/PATH/TO/MarshAI/dist/index.js
```

### Codex CLI

```bash
codex mcp add marshai -- node /ABS/PATH/TO/MarshAI/dist/index.js
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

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

---

## 3. Install the Companion Skill (Skill-First Workflow)

Install the portable `marshai` skill globally via the [Agent Skills CLI](https://github.com/vercel-labs/skills) so any supported coding agent knows how to bootstrap and operate MarshAI:

```bash
npx skills add CNJ-Devs/MarshAI -g
```

Or symlink `skills/marshai` directly from your local clone:

```bash
ln -s /ABS/PATH/TO/MarshAI/skills/marshai ~/.agents/skills/marshai
```

---

## 4. Customizing Executor Profiles & Local Gateways

Edit `~/.config/marshai/config.json` to add profiles (for example, isolated `CODEX_HOME`, different models, or Cockpit Tools / local proxy gateways):

```json
{
  "version": 1,
  "defaultExecutor": "codex",
  "defaultWaitMs": 30000,
  "defaultTimeoutMs": 600000,
  "executors": {
    "codex": {
      "adapter": "codex",
      "enabled": true,
      "command": "codex",
      "sandbox": "workspace-write",
      "useOutputSchema": true,
      "skipGitRepoCheck": false
    },
    "codex-fast": {
      "adapter": "codex",
      "enabled": true,
      "command": "codex",
      "sandbox": "workspace-write",
      "useOutputSchema": true,
      "extraArgs": ["-c", "model_reasoning_effort=\"medium\""]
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
  }
}
```

### Notes for Cockpit Tools Users
If you manage multiple GPT/Codex accounts via Cockpit Tools' local gateway (`http://localhost:<port>/v1`), any profile using the default `codex` command automatically inherits `~/.codex/config.toml` and `~/.codex/auth.json`. To point a separate MarshAI profile at another Codex instance directory, set `env.CODEX_HOME` on that profile.
