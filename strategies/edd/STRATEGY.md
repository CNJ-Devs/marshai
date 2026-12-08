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

## 3. Spec-First Verification & Workspace Hygiene

- **Spec-First, Red-Before-Edit**: Before editing code or contracts for a new requirement or bug fix, define Must-Not-Break invariants and target assertions, run both against the unmodified baseline (confirming invariants pass GREEN and target assertions fail RED for the expected reason), and verify both pass after edits.
- **Workspace Isolation (`<MARSHAI_HOME>/workspaces/edd/`)**: Store task-level contracts, scratch evaluation fixtures, rubrics, and audit notes inside `<strategy.workspace_path>` rather than polluting target repositories with temporary scripts or unrequested files.
- **Pre-Implementation Gate Alignment**: Before coding, verify whether planned work conflicts with existing repo gates/tests (or needs a new redline). Obtain explicit human approval first in a separate step if any gate baseline must change; never bundle gate relaxations inside feature work.
- **Authority Ordering**: External deterministic graders and compiled receipts always outrank executor prose and LLM speculation.

---

## 4. Independent Review, Convergence & Three-Track Gate Evolution

- **Diff Anchors from Core**: Use `git_snapshot` (`base_commit`, `head_commit`, `has_uncommitted_changes`) and `worktree_path` from `marshai_run` / `marshai_resume` / `marshai wait` to target `marshai_review` accurately (`base: git_snapshot.base_commit` or `uncommitted: true`).
- **Frozen Binary Rubric (Optional)**: For cross-model consistency or complex work, freeze 6–8 binary acceptance criteria before review and pass them via `marshai_review.instructions`, requiring explicit `PASS` or `FAIL` with evidence for each criterion.
- **No Hard Round Cap — Objective Blocking Gate & Scoped Re-Review**:
  - A finding triggers rework (`marshai_resume`) **only** when it satisfies both:
    1. **Contract violation or concrete reproduction** (never speculative "theoretically possible" prose); **and**
    2. **Realistic threat model** within the system's practical safeguards.
  - Round 1 inspects the full diff. From Round 2 onward, pass scoped `instructions` to `marshai_review` focusing on verifying prior Blocking fixes and direct regression risk (allowing newly spotted concrete, reproducible hard bugs, while forbidding open-ended speculative brainstorming).
- **Three-Track Gate Evolution**:
  1. **Feature / Fix Tasks**: Enforce locked stable gates. Record any newly discovered concrete gate gaps passively via `GATE_PROPOSAL:` notes in your handoff/backlog rather than expanding scope mid-feature.
  2. **Dedicated Gate Upgrade Tasks**: After collecting concrete incident fixtures, open a dedicated task adding the minimal deterministic rule needed (tested red-to-green).
  3. **Dedicated Gate Reviews**: Judge gate changes strictly by target catch rate, false-positive/runtime cost, complexity trade-offs (pruning redundant/slow checks), and legitimate future extension safety.
