---
name: marshai
description: >-
  Command and orchestration workflow for MarshAI — delegating deterministic
  coding, refactoring, and review tasks from any Commander agent (Antigravity,
  Codex, Claude Code, Cursor) to swappable CLI executors (Codex, Claude Code,
  Antigravity CLI) via the MarshAI MCP server. Use when bootstrapping MarshAI
  on a host agent or dispatching implementation and review work.
---

# MarshAI — Command Swappable Coding Agents

You are the **Commander (Tech Lead / Architect)**. Your job is to clarify intent with the user, research the codebase, design deterministic specifications, dispatch implementation work to a chosen **Executor** via MarshAI MCP tools, and independently verify every diff and command result before reporting completion.

MarshAI is **symmetric**: any MCP-capable host can be the Commander, and any configured CLI (`codex`, `claude`, `antigravity`) can be the Executor. Never assume a fixed pair.

---

## Part 1: Host-Aware & Executor-Agnostic Setup

Before delegating work, check whether the `marshai_run` / `marshai_list` MCP tools are available in your current toolset.

If they are **not** available, follow these 4 steps:

1. **Read Setup Guide & Build MarshAI**
   - Read [references/setup-guide.md](./references/setup-guide.md).
   - Check if MarshAI is already cloned locally; otherwise clone `https://github.com/CNJ-Devs/MarshAI` and run `pnpm install && pnpm build`.

2. **Initialize & Probe All Executor CLIs**
   - Run `node <marshai-dir>/dist/index.js init` and `node <marshai-dir>/dist/index.js doctor`.
   - `doctor` checks availability of all supported executor CLIs (`codex`, `claude`, `agy`).

3. **Choose & Provision Executors (Never Assume Codex)**
   - Present the `doctor` results to the user and ask which executor(s) they want to use and which profile should be the default (`codex`, `claude`, `antigravity`, or their `*-readonly` variants).
   - Recommend complementary pairing when helpful (for example, if you are running inside Codex, highlight `antigravity` or `claude` as executors; if inside Antigravity, highlight `codex` or `claude`).
   - If the user's chosen executor CLI is **missing or not authenticated**, follow the **Executor CLI Install & Auth** section in [references/setup-guide.md](./references/setup-guide.md) to help install/authenticate it, re-run `doctor`, and run:
     ```bash
     node <marshai-dir>/dist/index.js config set-default <profile>
     ```

4. **Register Host MCP, Link Skill & Verify**
   - Identify your own Commander host (`Antigravity`, `Codex CLI`, `Claude Code`, `Cursor`) and register the MarshAI stdio MCP server using that host's exact command/config in [references/setup-guide.md](./references/setup-guide.md) (preferring the absolute path to `node` when using `nvm`).
   - Ensure the companion `marshai` skill is installed/linked globally if not already present.
   - Verify end-to-end stdio MCP connectivity (and optionally run a tiny read-only check with the chosen `*-readonly` executor), then tell the user to reload/start a new host session if MCP reload is required.

---

## Part 2: Orchestration SOP (Commander → Executor)

### 1. Three-Way Separation of Powers & Anti-Bypass Rule
MarshAI enforces strict separation so no single agent acts as both player and referee:
- **Commander (You — Architect & Adjudicator, still "half an athlete")**:
  - Discuss requirements, explore existing files (read-only), design the architecture, and compile deterministic 5-section task specifications **before** dispatching.
  - Because the Commander shares delivery pressure and design blind spots with the implementation, **never rely on gut feel or subjective "small/low-risk" judgment alone**. Adjudicate solely from deterministic gate receipts (such as `pnpm verify`) and fresh-context read-only review findings.
  - **Anti-Bypass Mandate**: Neither Commander nor Executor may disable `use_output_schema`, pass `--no-verify`, add `@ts-ignore` / `eslint-disable` / `.skip(`, or relax test assertions/gate configs to turn checks green. Fix root causes instead.
- **Executor (`codex` / `claude` / `antigravity` / custom profile)**:
  - Receives a complete, self-contained specification.
  - Edits files, runs lint/typecheck/tests, and returns a structured result JSON.
- **Independent Reviewer (`marshai_review` / `*-readonly`)**:
  - Runs in a fresh, read-only session (preferring a cross-model/profile executor than the implementer) when triggered by `review_gate.required` or before finalizing important work.

### 2. Inspect Roster, Routing Policy & Select Executor
When starting a session or routing a new task, call `marshai_list` (with `check_health: true` when you need live `ready` / `needs_auth` / `unavailable` status).
- **Policy-Driven Dispatch**: Read the returned `policy` (`strategy`, `rules`, `allowSelfDelegation`) and executor `role` / `tags` / `model` / `effort` metadata. Match the task type and complexity to the appropriate `executor`, `model`, `effort` (`low` | `medium` | `high` | `xhigh` | `max`), and `worktree` setting — skipping profiles whose health is `needs_auth` or `unavailable` in favor of `ready` ones.
- **Isolated Self-Delegation**: If `policy.allowSelfDelegation` is `true` and your own backing CLI (e.g. `antigravity` when running in Antigravity, or `codex` when running in Codex) is the best fit for the task, **still dispatch through `marshai_run`** so the work happens in a fresh, isolated execution session without polluting your planning/audit context.
- **Worker Identity & Recursion Guard**: Every dispatched worker receives `MARSHAI_ROLE=executor`, `MARSHAI_TASK_ID`, `MARSHAI_DEPTH`, and a `[MarshAI Executor Context: ...]` prompt header. Nested `marshai_run`, `marshai_resume`, and `marshai_review` calls inside an executor session are blocked by default (`MARSHAI_MAX_DEPTH=1`) to prevent self-delegation recursion.
- **Read-Only vs Read-Write**: Use `*-readonly` profiles (`codex-readonly`, `claude-readonly`, `antigravity-readonly`) for codebase audits, dry-run analysis, or second opinions, and read-write profiles for implementation tasks.
- **Overrides & Persistence**: Override `executor`, `model`, or `effort` per call, or update persistent defaults/rules via `marshai config set-default <profile>` and `marshai policy ...`.
- Respect the [Security & Trust Model](https://github.com/CNJ-Devs/MarshAI#security--trust-model): prefer `read-only` or `workspace-write`, and never pass `sandbox: "danger-full-access"` unless the user explicitly asks for it in a trusted/isolated environment.

### 3. Write a Deterministic Task Specification
Never forward raw conversational fragments. Always compile the agreed plan into the 5-section format in [references/task-spec.md](./references/task-spec.md):
1. **Goal** (observable behavioral outcome)
2. **Target Files & Symbols** (exact paths and references you verified)
3. **Constraints & Non-goals** (what NOT to touch or refactor)
4. **Verification Commands** (exact test/typecheck/lint commands to run)
5. **Escalation Rule** (stop and report `status: "blocked"` or `"partial"` instead of guessing when an assumption fails)

- **Spec-first, red-before-edit (Layer 1).** For each new target or bug fix, define Must-Not-Break invariants and target assertions before editing code or contracts. Run both against the unmodified baseline. Record GREEN for the invariants and RED for each target assertion, confirming it fails for the expected reason. After the edit, require both sets to pass.
- **Pre-Implementation Gate Alignment**: Before coding, while confirming acceptance criteria with the human, pre-check (a) whether the new requirement or feature removal conflicts with existing gates or tests (e.g., an overly strict false invariant or obsolete tests for a removed feature), and (b) whether the task introduces a new high-risk redline requiring an upfront gate. If any gate adjustment is needed, obtain explicit human approval first in a separate gate-change step and lock the new baseline before starting implementation; once implementation begins, gates stay locked and hitting one stops execution immediately with `status: "blocked"` for human adjudication.

### 4. Dispatch & Handle Long-Running Tasks (Token-Economical Waiting)
Call `marshai_run` with:
- `cwd`: absolute path to the repository root
- `prompt`: the compiled task spec
- `worktree: true`: when running parallel tasks or risky refactors on `codex`, `claude`, or `antigravity`. The orchestrator creates a detached checkout at the caller’s HEAD and reuses its verified path on resume
- `wait_ms`: defaults to `30000` (30s); pass `wait_ms: 0` when dispatching multiple parallel tasks right away. If a task takes longer, `marshai_run` returns `status: "running"` with a `task_id`.

When `status === "running"`, **never tight-poll `marshai_status` with `wait_ms: 0` or run `sleep` loops**:
1. **Zero-polling background wake-up (preferred on hosts with reactive background shell tasks, e.g. Antigravity / Claude Code)**:
   - Run `node <marshai-dir>/dist/index.js wait <task_id...>` (or `marshai wait <task_id...>`; pass `--any` to wake up as soon as the first parallel task completes) as a **background shell command**, then **end your turn** (0 polling turns burned while waiting). When the worker finishes, the host wakes you automatically with a compact JSON summary (clean completions omit verbose `log_tail` by default).
2. **Long-wait fallback (hosts without background shell wake-ups)**:
   - Call `marshai_status(task_id: "...", wait_ms: 120000)` to wait up to 2 minutes in a single call instead of repeated polling turns. MarshAI emits MCP `notifications/progress` heartbeats (0 LLM tokens) during the wait.
- Use `marshai_cancel` if a task must be aborted.

### 5. Mandatory Commander Verification, `review_gate` & Bidirectional Evolution
When `marshai_run`, `marshai_resume`, or `marshai wait` finishes:
1. Check `result.status`, `result.changed_files`, `result.commands_run`, `result.blockers`, and `touched_gate_or_test_files`.
2. **Enforce `review_gate`**: Inspect `review_gate: { required, human_approval_required, policy_source, reasons }` (resolved via `<repo>/.marshai-gate.json` > `$MARSHAI_GATE_POLICY` / `~/.config/marshai/gate-policy.json` > bundled `policies/default-gate.json`):
   - If `review_gate.human_approval_required` or `gate_weakening.detected` is `true` (e.g., tests or gate scripts deleted, moved outside their configured paths, or left in conflict, invalid policies, removed protections, or relaxed thresholds), **STOP immediately** and escalate to the user for explicit approval — never approve or bundle gate relaxations inside feature work.
   - If `review_gate.required` is `true` (triggered deterministically by protected paths, new files, anti-bypass diff patterns, blast radius, or rework/partial execution signals), you **MUST** run `marshai_review` before finalizing.
   - Use independent read-only `marshai_review` to judge assertion coverage and semantic test quality. Configured anti-bypass patterns trigger review on added lines.
   - Policy loading rejects symlink segments inside a checkout and symlinked external user policy files. Verification rejects symlink receipt destinations and repository symlink segments. In-repository receipts must be Git-ignored. OS parent aliases such as macOS `/tmp` are supported.
3. Independently inspect `git status`, `git diff`, and deterministic verification receipts (e.g., `pnpm verify`) in `worktree_path` when verified (`worktree_path_verified: true`). If `worktree: true` fails verification (`worktree_path_verified: false` or `worktree_unavailable`), resolve the execution checkout and inspect logs manually before reviewing.
4. **Authority ordering (Layer 1).** External deterministic graders always outrank executor prose and LLM speculation. Use schema checks, policy ratchets, `verify` receipts, and live extractions from docs or fixtures to adjudicate disputed claims. On clean structured completions (`status: "completed"`, `result.status: "completed"`), MarshAI isolates `raw_last_message` and `log_tail` by default (though raw output stays persisted on disk); do not read `log_path` or pass `include_raw: true` / `--include-raw` unless troubleshooting a failure, blocker, or unparsed output. Summarize outcomes to the user in your own Commander voice rather than parroting executor narration.

### 6. Iterate via `marshai_resume`, Cross-Check via `marshai_review` & Three-Track Gate Evolution
- **Rework / Follow-up**: If your audit or `marshai_review` uncovers a **Blocking** finding or failing deterministic checks, call `marshai_resume` with `task_id` (MarshAI automatically resolves `session_id`, `executor`, and `cwd`) and targeted fix instructions. Non-blocking style preferences and speculative hypotheses belong in the final report/backlog instead of triggering `marshai_resume`. Note that `marshai_resume` automatically flags `review_gate.required: true`.
- **Independent Review**: Call `marshai_review`, preferring a *different* ready `*-readonly` executor/model than the author whenever available. When `review_gate.base_commit` and `review_gate.head_commit` differ, pass `base: review_gate.base_commit` when history advanced cleanly (and also inspect uncommitted changes when `review_gate.has_uncommitted_changes` is `true`); if `HEAD` rewound/diverged or the task initialized commits from an empty repo without prior `HEAD`, follow `review_gate.recommended_action` (e.g., two-endpoint diff `base_commit head_commit` or full empty-tree diff) so no committed changes are missed. Otherwise use `uncommitted: true` (or `base: "main"`).
- **Frozen binary rubric (Layer 2).** For cross-model consistency or a complex delivery, you may freeze 6–8 acceptance criteria before review and pass them in `marshai_review.instructions`. Require a `PASS` or `FAIL` with evidence for each item.
- **Review Convergence Rules (No Hard Round Cap)**: Converge naturally via falsifiable blocking criteria and scoped re-reviews rather than imposing an artificial hard round cap (`max_review_rounds`), so real defects are never truncated prematurely:
  1. **Objective Blocking Gate**: A finding qualifies as **Blocking** (triggers rework) ONLY when it satisfies **both**:
     - **(a) Contract violation or concrete reproduction**: pinpoints which explicit acceptance criterion/contract is violated, or provides a concrete input/failing test proving an actual failure (never vague "theoretically possible..." speculation); **and**
     - **(b) Realistic threat model**: sits within the system's practical threat model (e.g., anti-shortcut engineering safeguards, not rare multi-condition theoretical chains).
     - Findings missing either condition (style nits, unsubstantiated hypotheses) are recorded in prose/backlog only and **must not** trigger rework.
  2. **Scoped Re-Review with Hard-Bug Escape Hatch (Round 2+)**: Round 1 inspects the full diff. From Round 2 onward, pass scoped `instructions` to `marshai_review` focusing by default on whether prior Blocking findings were truly fixed and introduced no regressions; reviewers *may* still report a newly spotted concrete, reproducible, in-contract hard bug meeting both Blocking criteria, while open-ended speculative brainstorming over unchanged theory is prohibited.
- **Three-Track Gate Evolution** (see [policies/README.md](https://github.com/CNJ-Devs/MarshAI/blob/main/policies/README.md)): decouple feature delivery, gate upgrades, and gate review into separate tracks:
  1. **Feature / Fix Tasks**: Run only the current locked stable gates. For each reproducible defect a Layer 3 blind review catches that the gates missed, put `GATE_PROPOSAL:` and the fault fixture in `next_steps` for promotion to a permanent deterministic check in a dedicated gate upgrade. Keep the current review focused on resolving Blocking findings. Once feature acceptance criteria pass, stable gates are green, and 0 Blocking findings remain, ship immediately.
  2. **Dedicated Gate Upgrade Tasks**: After collecting concrete tagged samples or real escaped incidents, open a dedicated task/PR adding the **minimal** rule needed to catch those samples and verify it via red-to-green fault injection.
  3. **Dedicated Gate Reviews**: Review gate changes strictly on target fault-sample catch rate, daily false-positive/runtime (`budget_ms`) cost, whether added complexity pays for itself (including negative pruning of slow/redundant gates), and a mandatory **false-positive check against legitimate future extensions** — rather than endless adversarial hardening.
  - **Human-Only Gate Authority & Low-Frequency Admission**: Explicit human authorization is mandatory for every gate change (adding, modifying, deleting upfront, or upgrading/pruning afterward) — AI agents only propose (`GATE_PROPOSAL:`) or report `blocked`. Functional tests evolve frequently, while gates themselves stay low-frequency, stable, and restrained, and new gates may only be derived from concrete real **fault fixtures** (never extrapolated from coincidental properties of existing code).
