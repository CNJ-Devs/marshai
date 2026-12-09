# EDD Layer 2 & Layer 3 Review Template

- **Repository**: `<repo>`
- **Task / Run ID**: `<task-or-run>`
- **Diff Anchors (`git_snapshot`)**: `base_commit: <sha>` | `head_commit: <sha>` | `has_uncommitted_changes: <bool>`
- **Workspace Artifact Directory**: `<MARSHAI_HOME>/workspaces/edd/evals/<repo>/<task-or-run>/`

---

## Part A: Frozen Binary Rubric (PASS / FAIL + Evidence)

Freeze 6–8 binary criteria before implementation review. Both Commander and heterogeneous `marshai_review` evaluate every item independently until dual-model `100% PASS`.

| ID | Frozen Binary Criterion | Commander (`PASS`/`FAIL`) | Reviewer (`PASS`/`FAIL`) | Concrete Evidence (`file:line` / command receipt) |
| :--- | :--- | :--- | :--- | :--- |
| R1 | `<observable contract or invariant>` | `PASS` / `FAIL` | `PASS` / `FAIL` | `<path:line or command exit>` |
| R2 | `<anti-gaming / readability / boundary check>` | `PASS` / `FAIL` | `PASS` / `FAIL` | `<path:line or receipt>` |
| R3 | `<...>` | `PASS` / `FAIL` | `PASS` / `FAIL` | `<...>` |

---

## Part B: Objective Blocking Gate & Round 2+ Scoped Re-Review Instructions

A finding triggers rework (`marshai_resume`) **only** when both hold:
1. **Contract violation or concrete reproduction** (never speculative prose); AND
2. **Realistic threat model** within actual system boundaries.

Copy into `marshai_review.instructions` from **Round 2 onward**:

```text
Scoped Re-Review (Round N):
1. Verify fixes for prior Blocking findings: [<list prior blocker IDs>].
2. Check direct regression risk introduced by the latest changes.
3. Carry forward prior PASS verdicts and evidence for unaffected rubric items; re-evaluate only previously FAIL items and any criteria whose evidence or behavior the fix could affect (PASS or FAIL with file:line evidence).
4. Only raise new Blockers for concrete, reproducible contract/safety bugs; do not brainstorm nitpicks.
```

---

## Part C: Layer 3 — Single-Round Pure Blind Discovery Audit Checklist

Run **one** bounded read-only `marshai_review` pass after Layer 2 reaches dual-model `100% PASS`:

- **Allowed Inputs Only**:
  - [ ] Repository path (`cwd` / verified `worktree_path`)
  - [ ] `git diff` anchored by `git_snapshot` (`base_commit` / `head_commit`)
  - [ ] Canonical in-repo docs (`README.md`, design/API docs)
- **Strict Redlines (Forbidden Inputs)**:
  - [ ] No external task contract or user prompt transcript passed
  - [ ] No `<MARSHAI_HOME>/workspaces/edd/evals/` scripts or test outputs passed
  - [ ] No Frozen Binary Rubric hints or prior review threads passed
- **Handling Findings**:
  - [ ] Filter strictly by the Objective Blocking Gate above
  - [ ] Promote every confirmed defect into Layer 1 permanent regression checks and re-verify
