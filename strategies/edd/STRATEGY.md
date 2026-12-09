# MarshAI Strategy: `edd` (Evaluation-Driven Development)

The **`edd`** strategy is an optional, agent-facing Commander playbook bundled with MarshAI. It decouples verification methodology from MarshAI Core:

- **Static Definition Directory** (`definition_path`): `<MARSHAI_HOME>/strategies/edd/` (upgradable safely without touching runtime state).
- **Isolated Strategy Workspace** (`workspace_path`): `<MARSHAI_HOME>/workspaces/edd/` (writable solely by the Commander; kept completely separate from target repositories and `workspace-write` executors).

---

## 1. Three-Way Separation of Powers & Anti-Bypass Rule

Enforce strict separation so no single agent acts as both player and referee:

- **Commander (You — Architect & Adjudicator)**:
  - Clarify requirements, explore existing code (read-only), design architecture, and compile deterministic 5-part task specifications before dispatching.
  - Because the Commander shares delivery pressure with the implementation, never judge solely on subjective "small/low-risk" gut feel. Adjudicate from deterministic gate receipts and fresh-context read-only review findings.
  - **Anti-Bypass Mandate**: Never disable `use_output_schema`, pass `--no-verify`, add `@ts-ignore` / `eslint-disable` / `.skip(`, or loosen test assertions/gate configs to fake a green check. Fix root causes instead.
- **Executor (`codex` / `claude` / `antigravity` / custom profile)**:
  - Receives a complete, self-contained specification and executes edits/tests in `cwd` (or the verified `worktree_path`).
- **Independent Reviewer (`marshai_review` / `*-readonly`)**:
  - Runs in a fresh, read-only session (preferring a different model/profile than the implementer).

---

## 2. Deterministic Diff Gates via External `trust-gates`

MarshAI Core intentionally ships **no** built-in diff-gate engine or hardcoded policy engine. Under the `edd` strategy, delegate deterministic diff checks, monotonic ratchets, and verification receipts to the dedicated external skill/tooling:

- **External Skill**: [`CNJ-Devs/trust-gates`](https://github.com/CNJ-Devs/trust-gates)
- Install if missing in your Commander host:
  ```bash
  npx skills add CNJ-Devs/trust-gates -g
  ```
- When completing non-trivial repository changes under `edd`, run `trust-gates` (plus the repository's own verification command such as `pnpm verify` or project test suites) independently against the execution checkout (`worktree_path` when `worktree_path_verified: true`, or `cwd` only for non-worktree tasks).
- If `worktree: true` was requested and `worktree_path_verified` is `false` (or `worktree_unavailable`), **STOP verification** and inspect `error` / logs manually — never fall back to running verification in `cwd` as a proxy for an isolated worktree.
- If `trust-gates` reports a human-approval trigger (such as deleted/moved tests, weakened gate configs, or unresolved test conflicts), **STOP immediately** and escalate to the user for explicit approval before continuing.

---

## 3. Signal-Driven Convergence & Two-Stage Plateau Stop (No Fixed Total Round Cap)

For stretch, optimization, or complex refactoring tasks, replace brittle fixed total round limits (**no fixed total round cap**) with signal-driven convergence governed by monotonic ratchets and diminishing-return stops:

- **Strict `best_green` Ratchet**: Before editing, verify a passing baseline receipt for permanent invariants and quality guards (`best_green #0`). Thereafter, a candidate pass advances `best_green` only when **both** conditions hold:
  1. All permanent invariants, functional assertions, and anti-gaming / readability guards remain 100% passing; **and**
  2. The target metric improves by at least `max(min_abs, min_pct)` (for example, `max(15 lines, 2%)`), **or** achieves terminal goal attainment by reaching the stated goal cleanly (stop as a completed pass rather than requiring another ratchet step).
- **1st Plateau → Revert & Force Axis Pivot**: If a candidate pass fails to advance `best_green` cleanly, do not stop immediately and do not keep pushing minor tweaks along the same path. Revert to `best_green` and execute a mandatory **Axis Pivot** to a fundamentally different architectural or solution axis (for example: table-driven schemas, shared streaming pipelines, or precomputed context reuse).
- **2nd Consecutive Plateau → Clean Stop + Empirical Lower-Bound Ledger**: If the pivoted axis also fails to yield a valid `best_green` gain without breaking invariants or quality guards, stop cleanly at `best_green` and emit a falsifiable **Empirical Lower-Bound Ledger** ([`./templates/lower-bound-ledger.md`](./templates/lower-bound-ledger.md)) containing:
  - Pass-by-pass metric trajectory
  - Per-module / per-responsibility cost breakdown
  - Explicit conflict map identifying which invariant, feature, or quality guard must relax to go further — **never silently relaxing the original requirement post-hoc to fabricate a pass**

---

## 4. Stratified 3-Layer EDD Verification (`workspaces/edd/evals/`)

Keep target-repository test suites clean while isolating all ephemeral task-level evaluation contracts, calibration scripts, rubrics, and ledgers under `<MARSHAI_HOME>/workspaces/edd/evals/<repo>/<task-or-run>/`.

- **Pre-Implementation Gate Alignment & Authority Ordering**: Before editing code, check whether planned changes conflict with existing repository gates or require a separate human-approved baseline adjustment. External deterministic graders and compiled receipts always outrank executor prose and LLM speculation.
- **Layer 1 — Deterministic Harness (Permanent Invariants vs. Task-Scoped Targets)**:
  - Distinguish permanent **Must-Not-Break Invariants** (checked across tasks) from ephemeral **Task-Scoped Target Requirements** (stored in `<MARSHAI_HOME>/workspaces/edd/evals/<repo>/<task-or-run>/`). Before editing, run both on the unmodified baseline to confirm invariants/guards pass GREEN (locking `best_green #0`) and target assertions fail RED for the expected reason, then verify both pass GREEN after edits without polluting the target repo or loosening targets post-hoc.
  - Promote confirmed bugs uncovered in Layer 2 or Layer 3 into permanent product regression checks so fixes remain locked; if a finding exposes a gap in a locked repository/platform gate, preserve the reproducing fixture in `<MARSHAI_HOME>/workspaces/edd/evals/<repo>/<task-or-run>/` and log a `GATE_PROPOSAL:` per Section 5 rather than altering locked gates mid-feature without explicit human approval.
- **Layer 2 — Cross-Model Binary Rubric (`PASS` / `FAIL`) + Scoped Re-Review**:
  - Freeze concrete binary acceptance criteria upfront using [`./templates/binary-rubric.md`](./templates/binary-rubric.md).
  - Run independent evaluations from both Commander and a heterogeneous read-only executor (`marshai_review`, anchored via `git_snapshot` fields `base_commit`, `head_commit`, and `has_uncommitted_changes`) against the same frozen binary rubric, requiring explicit `PASS` or `FAIL` verdicts backed by evidence.
  - Enforce Objective Blocking Criteria: trigger rework (`marshai_resume`) **only** on findings with both (1) a contract violation or concrete reproduction (never speculative "theoretically possible" prose) and (2) a realistic threat model.
  - Round 1 inspects the full diff. From Round 2 onward, pass **Scoped Re-Review** `instructions` focusing on verifying prior blocking fixes and direct regression risk (allowing newly spotted concrete, reproducible hard bugs while forbidding open-ended nitpicks) until both models converge on `100% PASS`.
- **Layer 3 — Single-Round Pure Blind Discovery Audit**:
  - After Layer 1 and Layer 2 converge, run **one** bounded read-only pass by a heterogeneous reviewer (`marshai_review`) given **only** the repository path, `git diff` (via `git_snapshot`), and canonical repository docs — with strictly **no external contract, eval scripts, or rubric hints** — filtered by objective blocking criteria to catch unknown unknowns outside the written rubric.
  - Promote confirmed Layer 3 product defects into Layer 1 permanent regression checks and re-verify before completion (recording any locked-gate gaps as `GATE_PROPOSAL:` fixtures per Section 5).

---

## 5. Three-Track Gate Evolution

1. **Feature / Fix Tasks**: Enforce locked stable gates. Record newly discovered concrete gate gaps passively via `GATE_PROPOSAL:` notes in your handoff/backlog rather than expanding scope mid-feature.
2. **Dedicated Gate Upgrade Tasks**: After collecting concrete incident fixtures, open a dedicated task adding the minimal deterministic rule needed (tested red-to-green).
3. **Dedicated Gate Reviews**: Judge gate changes strictly by target catch rate, false-positive/runtime cost, complexity trade-offs (pruning redundant/slow checks), and legitimate future extension safety.
