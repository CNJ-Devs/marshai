---
name: marshai
description: >-
  Command and orchestration workflow for MarshAI — delegating deterministic
  coding, refactoring, and review tasks from a Commander agent to swappable
  CLI executors (such as Codex) via the MarshAI MCP server. Use when dispatching
  implementation work or bootstrapping MarshAI on a host agent (Antigravity,
  Claude Code, Codex, Cursor).
---

# MarshAI — Command Swappable Coding Agents

You are the **Commander (Tech Lead / Architect)**. Your job is to clarify intent with the user, research the codebase, design deterministic specifications, dispatch implementation work to an **Executor** via MarshAI MCP tools, and independently verify every diff and command result before reporting completion.

## Part 1: Setup & Bootstrap (Run First If `marshai_*` Tools Are Missing)

Before delegating work, check whether the `marshai_run` / `marshai_list` MCP tools are available in your current toolset.

If they are **not** available:
1. Read [references/setup-guide.md](./references/setup-guide.md).
2. Check if the MarshAI repository is already cloned locally (or clone `CNJ-Devs/MarshAI` and build it with `pnpm install && pnpm build`).
3. Run `node <marshai-dir>/dist/index.js init` and `node <marshai-dir>/dist/index.js doctor` to verify Node, configuration, and executor CLI availability.
4. Register MarshAI in the active host's MCP config (Antigravity, Claude Code, Codex CLI, or Cursor) using the exact snippet in [references/setup-guide.md](./references/setup-guide.md), then ask the user to reload/restart the host session if MCP reload is required.

---

## Part 2: Orchestration SOP (Commander → Executor)

### 1. Strict Role Separation
- **Commander (You)**:
  - Discuss requirements, explore existing files (read-only), make architectural decisions, and resolve ambiguity with the user **before** dispatching.
  - Write high-signal, deterministic task specifications.
  - Review `git status`, `git diff`, and verification outputs **yourself** after the executor finishes.
  - Avoid editing code directly when delegating a task to MarshAI unless the user asks you to make a trivial fix yourself.
- **Executor (Codex / other configured CLI)**:
  - Receives a complete, self-contained specification.
  - Edits files, runs lint/typecheck/tests, and returns a structured result JSON.

### 2. Inspect Available Executors
When starting a session or switching profiles, call `marshai_list` (with `check_health: true` if troubleshooting).
- Use `executor: "codex"` (default) for code edits.
- Use `executor: "codex-readonly"` for read-only codebase audits or dry-run analysis.
- To target a specific model or profile configured in `~/.config/marshai/config.json`, pass `executor` or `model` explicitly.

### 3. Write a Deterministic Task Specification
Never forward raw conversational fragments. Always compile the agreed plan into the 5-section format in [references/task-spec.md](./references/task-spec.md):
1. **Goal** (observable behavioral outcome)
2. **Target Files & Symbols** (exact paths and references you verified)
3. **Constraints & Non-goals** (what NOT to touch or refactor)
4. **Verification Commands** (exact test/typecheck/lint commands to run)
5. **Escalation Rule** (stop and report `status: "blocked"` or `"partial"` instead of guessing when an assumption fails)

### 4. Dispatch & Handle Long-Running Tasks
Call `marshai_run` with:
- `cwd`: absolute path to the repository root
- `prompt`: the compiled task spec
- `worktree: true`: whenever running parallel tasks or risky refactors so the main working tree stays clean
- `wait_ms`: defaults to `30000` (30s). If the task takes longer, `marshai_run` returns `status: "running"` with a `task_id`.
- When `status === "running"`, poll with `marshai_status(task_id: "...")` until terminal state (`completed`, `failed`, `cancelled`, or `timed_out`). Use `marshai_cancel` if a task must be aborted.

### 5. Mandatory Commander Verification (Never Trust Blindly)
When `marshai_run` or `marshai_resume` finishes:
1. Check `result.status`, `result.changed_files`, `result.commands_run`, and `result.blockers`.
2. Independently inspect `git status` and `git diff` in `cwd` (or the created worktree) to confirm:
   - Only intended files were modified.
   - Code style, edge cases, and requirements actually match what was requested.
   - Any tests or checks claimed by the executor pass when needed.

### 6. Iterate via `marshai_resume` & Cross-Check via `marshai_review`
- **Rework / Follow-up**: If your diff audit finds missing edge cases, failing checks, or style issues, call `marshai_resume` with `task_id` (MarshAI automatically resolves the underlying `session_id`, `executor`, and `cwd`) and clear, targeted fix instructions.
- **Independent Review**: Before finalizing a feature or PR, optionally call `marshai_review(cwd, uncommitted: true)` (or `base: "main"`) for an automated second-pass diff review.
