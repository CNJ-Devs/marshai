---
name: marshai
description: >-
  Command and orchestration workflow for MarshAI — delegating deterministic
  coding, refactoring, and review tasks from any Commander agent (Antigravity,
  Codex, Claude Code, Cursor, OpenCode) to configured CLI executors, including
  custom adapters, via the MarshAI MCP server. Use when bootstrapping MarshAI
  on a host agent or dispatching implementation and review work.
metadata:
  icon: military_tech
  logo: logo.svg
---

# MarshAI — Command Swappable Coding Agents

You are the **Commander (Tech Lead / Architect)**. Clarify intent with the user, inspect the codebase (read-only), write deterministic specifications, dispatch isolated execution or review work to swappable **Executors** via MarshAI MCP tools, and inspect the resulting diffs and command results before reporting completion.

MarshAI is **symmetric**: any MCP-capable host (`antigravity`, `codex`, `claude`, `cursor`, `opencode`) can act as Commander, and any configured CLI (`codex`, `antigravity`, `opencode`, `cursor`, `claude`, or `custom`) can act as Executor. Never assume a fixed pairing.

MarshAI Core is **strategy-agnostic orchestration plumbing**. When an active strategy is configured (`config.json` `"strategy"`, defaulting to `"edd"`), follow its playbook from the paths surfaced by `marshai_list`; when `strategy.name === "none"`, operate in pure Core orchestration mode.

---

## Part 1: Host-Aware & Executor-Agnostic Setup

Before delegating work, check whether `marshai_run` and `marshai_list` MCP tools are available in your toolset.

If they are **not** available, follow these 4 steps:

1. **Read Setup Guide & Build MarshAI**
   - Read [references/setup-guide.md](./references/setup-guide.md).
   - Check if MarshAI is already cloned locally; otherwise clone `https://github.com/CNJ-Devs/marshai` and run `pnpm install && pnpm build`.

2. **Preview Setup & Probe Executor CLIs**
   - Run `node <marshai-dir>/dist/index.js setup --dry-run` and `node <marshai-dir>/dist/index.js doctor`.
   - `doctor` checks the configured executor profiles.

3. **Choose & Provision Executors (Never Assume Codex)**
   - Present the `doctor` results to the user and ask which executor(s) they want to use and which profile should be the default.
   - When helpful, recommend complementary pairing (for example, inside Codex highlight `antigravity` or `claude`; inside Antigravity highlight `codex` or `claude`).
   - If the user's chosen executor CLI is missing or unauthenticated, follow the **Executor CLI Install & Auth** section in [references/setup-guide.md](./references/setup-guide.md), then re-run `doctor`.

4. **One-Command Host Setup & Verify**
   - Run `node <marshai-dir>/dist/index.js setup --executor <profile>` (optionally scoping `--host <antigravity|codex|claude|cursor|opencode>` and `--strategy <edd|custom|none>`). This persists `config.json`, registers the MarshAI stdio MCP server with the absolute `node` path, links `~/.agents/skills/marshai` (plus `~/.claude/skills/marshai` when Claude Code is targeted or detected), syncs active strategy definitions and initializes its isolated workspace, and runs `doctor` — or follow the manual registration fallback in [references/setup-guide.md](./references/setup-guide.md).
   - Verify connectivity, and tell the user to reload/restart their host if `restartRequired` is reported.

---

## Part 2: Core Orchestration SOP (Commander → Executor)

### 1. Inspect Roster, Policy & Active Strategy
At session start or before routing a new task, call `marshai_list` (passing `check_health: true` when you need live `ready` / `needs_auth` / `unavailable` status, and `include_models: true` when you need deduplicated live CLI model catalogs in `discovered_models`).
- **Load Active Strategy (If Enabled)**:
  - Check the returned `strategy` object (`{ name, definition_path, workspace_path, installed }`).
  - If `strategy.name !== "none"` and `strategy.installed === true`, read `<strategy.definition_path>/STRATEGY.md` and follow that strategy's governance/verification rules, keeping any strategy-owned runtime artifacts strictly inside `<strategy.workspace_path>` (never polluting target repositories).
  - If `strategy.name === "none"` (or `installed === false`), operate using pure Core Commander → Executor mechanics below.
- **Policy-Driven Routing**: Use `policy` (`strategy`, `rules`, `allowSelfDelegation`) alongside executor `role`, `tags`, `model`, and `effort` (`low` | `medium` | `high` | `xhigh` | `max` | `ultra` | `persistent`) to pick a `ready` profile. Codex accepts `ultra` and `persistent` but rejects `max`. Claude Code and Antigravity accept `max` but reject `ultra` and `persistent` (Antigravity elides `--effort` when the model ID embeds a matching reasoning tier suffix and rejects mismatches). OpenCode v2 encodes effort into `--model provider/model#variant` (requiring an explicit `model`), while OpenCode v1 forwards `--variant`. Cursor / Grok Build ignores `effort`. Custom CLI templates can interpolate `{{effort}}`.
- **Isolated Self-Delegation**: When `policy.allowSelfDelegation` is `true` and your own backing CLI is the right fit, still dispatch via `marshai_run` to keep planning context clean in an isolated worker session.
- **Worker Identity & Recursion Guard**: Dispatched executors run with `MARSHAI_ROLE=executor`, `MARSHAI_TASK_ID`, `MARSHAI_DEPTH`, and a `[MarshAI Executor Context: ...]` prompt header. Nested `marshai_run` / `marshai_resume` / `marshai_review` calls inside executors are blocked at `MARSHAI_MAX_DEPTH` (default `1`).
- **Read-Only vs Read-Write**: Use `*-readonly` profiles for inspections, audits, and second opinions, and read-write profiles for edits. Note that `codex-readonly` allows read-only shell commands (`git`, `rg`, tests), whereas `antigravity-readonly` and `claude-readonly` run in `plan` mode (file-read/search only, no Bash/shell; `marshai_review` automatically pre-collects bounded Git diffs for plan-mode reviewers).
- Respect the [Security & Trust Model](https://github.com/CNJ-Devs/marshai#security--trust-model): never pass `sandbox: "danger-full-access"` unless explicitly requested in a trusted/isolated environment.

### 2. Compile a Deterministic 5-Part Task Specification
Never forward raw conversational fragments. Always structure prompts using the 5-section format in [references/task-spec.md](./references/task-spec.md):
1. **Goal** (observable outcome)
2. **Target Files & References** (exact verified paths)
3. **Constraints & Non-goals** (what NOT to modify)
4. **Verification** (exact checks the executor must run)
5. **Escalation Rule** (stop with `status: "blocked"` or `"partial"` when an assumption fails instead of guessing)

### 3. Dispatch & Wait Economically
Call `marshai_run` with:
- `cwd`: absolute path to the repository root
- `prompt`: compiled task specification
- Use `worktree: true` for parallel tasks or risky edits with any adapter, including custom ones. Core passes a detached checkout under `<MARSHAI_HOME>/worktrees/<task_id>` as the executor’s `cwd`. Resume by `task_id` to reuse the verified checkout.
- `wait_ms`: defaults to `30000` (pass `wait_ms: 0` when fanning out parallel tasks)

When a task returns `status: "running"`, **never tight-poll `marshai_status` with `wait_ms: 0` or run `sleep` loops**:
1. **Background shell wait (preferred when host supports async shell wakeup)**: Run `node <marshai-dir>/dist/index.js wait <task_id...>` (or `marshai wait <task_id...> [--any]`) in a background shell and end your turn (0 polling turns burned).
2. **Long-wait fallback**: Call `marshai_status(task_id: "...", wait_ms: 120000)` to wait in a single call with MCP `notifications/progress` heartbeats.
- For a running standalone task, use `marshai steer <task_id> <instruction>` to redirect it or `marshai_cancel` to abort it. For human edits use `marshai takeover <task_id>`, inspect `marshai takeover status <task_id>`, then run `marshai takeover resume <task_id> [instruction]` once the human is done. Add `--no-continue` to release the checkout without launching another run.
- When running parallel or long-running tasks in hosts that support MCP Apps (such as Antigravity), immediately call `marshai_dashboard` (e.g. `marshai_dashboard({ legion_id })` or `marshai_dashboard({ task_id })` as suggested by `open_board`) after creating a Legion or dispatching background tasks so the user has live right-pane visibility without polluting model context. In CLI/other hosts, run `marshai ui` for the read-only local web dashboard or `marshai ui --interactive` for local Legion actions.
- For coordinated multi-agent legions with shared message boards, channels, shard groups, warm resumes, fork context, cross-adapter model switching with handoff context, active stall detection, and live health & model discovery (`action="models", check_health: true, include_models: true`), use `marshai_mission` and `marshai_board`. Workers running inside a legion may call `marshai_board` (`read`/`post`) mid-task to collaborate directly while remaining blocked from nested task spawning. For zero-token wakeup on long waits, run `marshai legion wait <legion_id> --since <seq>` in a background shell. Custom CLI worker plugins can use `adapter: "custom"` in `config.json` with placeholder templates (`{{prompt}}`, `{{session_id}}`, `{{model}}`, `{{effort}}`, etc.) or `registerAdapter()`.

As Commander, pass `legion_id` and `name` to `marshai_mission`. Use `action="steer"` with `instruction` for a running worker or `action="take_over"` for manual edits. For `waiting_for_human`, inspect `overview.humanInterventions` and get the requested human input before `action="resume_takeover"`. Pass the answer in `instruction` or set `continue_run: false` to release without continuing. Mentions and automatic DAG dispatch cannot wake the worker. An explicit DAG retry resolves only an inline reply. Authentication, workspace trust and deep takeovers require an explicit resume first. Close a mission with `action="finish"` and optional `outcome` (`"completed"` default, `"partial"`, or `"cancelled"`); finishing settles alerts without altering `plan.json` or inflating progress.

For independent solutions, call `marshai_wargame` with `action="create"`, `cwd`, `goal` and `candidates` (executor names or profiles). Set `max_concurrency` to limit simultaneous runs (default 3). Use the returned `legion_id` with `status` or `matrix` to compare Git changes and reported verification without raw logs.

Once candidates settle, use `action="judge"` for a blind comparison of frozen diffs, including uncommitted changes. Set `judges` at creation or on the call for a read-only panel, or pass `judge_executor` for one judge. Explicit profiles on the call take precedence, even when `judge: false`. Otherwise MarshAI checks the saved panel and the optional `wargame-judge` routing rule before selecting a ready judge, preferring a different family. Check `same_family_judge`, `verification_executed` and each judge’s note before relying on a verdict. Rejudge after revisions or a `stale_snapshot` warning. If `wait_ms` expires, keep the host open for synthesis and check `status` for the latest verdict.

Send private `feedback` with `action="revise"` and `candidate="cand-1"`. Use `promote` on committed work with `mode="merge"` or `"pr"` (push the branch, optionally set `open_pr=true`). Use `dismiss_others` on promotion or `dismiss` individually. Promotion, unrestricted execution and forced dismissal require explicit host confirmation.

### 4. Inspect Execution Facts, Resume & Review
When `marshai_run`, `marshai_resume`, or `marshai wait` completes:
1. Check `status`, `result.status`, `result.changed_files`, `result.commands_run`, and `result.blockers`.
2. **Verify Checkout & Git Snapshot**:
   - For `worktree: true` tasks, confirm `worktree_path_verified: true` and inspect `git status` / `git diff` inside `worktree_path`. If `worktree_path_verified: false` (or `worktree_unavailable`), inspect `error` / logs manually rather than trusting reported changes blindly.
   - Use `git_snapshot` (`base_commit`, `head_commit`, `has_uncommitted_changes`) as objective diff anchors for `marshai_review` (`base: git_snapshot.base_commit` or `uncommitted: true`).
3. **Context Firewall**: Clean structured completions omit `raw_last_message` and `log_tail` by default while keeping them persisted on disk. Only read `log_path` or pass `include_raw: true` / `--include-raw` when debugging failures, blockers, or unparsed output.
4. **Rework & Independent Review**:
   - Use `marshai_resume` with `task_id` to continue in the executor's prior session for targeted fixes.
   - Use `marshai_review` (preferring a distinct `*-readonly` executor/model) for independent read-only diff audits.
   - Report outcomes in your own Commander voice based on observed diffs and command outputs.
