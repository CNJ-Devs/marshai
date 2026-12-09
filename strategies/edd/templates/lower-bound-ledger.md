# Empirical Lower-Bound Ledger

- **Repository**: `<repo>`
- **Task / Run ID**: `<task-or-run>`
- **Workspace Artifact Directory**: `<MARSHAI_HOME>/workspaces/edd/evals/<repo>/<task-or-run>/`
- **Original Target Metric**: `<e.g., <= 580 lines / <= 2000ms>` (never silently relaxed post-hoc)
- **Ratchet Threshold**: `max(min_abs, min_pct)` = `<e.g., max(15 lines, 2%)>`
- **Final `best_green`**: Pass `#<k>` | Commit `<sha>` | Metric `<value>`
- **Stop Reason**: `2nd Consecutive Plateau` (1st Plateau reverted & axis-pivoted; pivoted axis failed strict `best_green` ratchet)

---

## 1. Pass-by-Pass Metric Trajectory

| Pass | Solution Axis / Approach | Measured Metric | Delta vs `best_green` | Invariants & Guards (100%?) | Outcome (`advance` / `plateau-1-pivot` / `plateau-2-stop`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Baseline | Starting state | `<val>` | `—` | `PASS` | `best_green #0` |
| Pass 1 | `<axis 1>` | `<val>` | `<delta>` | `PASS` | `advance (best_green #1)` |
| Pass N | `<same axis stall / regression>` | `<val>` | `<delta>` | `PASS` / `FAIL` | `plateau-1-pivot` (reverted) |
| Pass N+1 | `<pivoted axis 2>` | `<val>` | `<delta>` | `PASS` / `FAIL` | `plateau-2-stop` (reverted to `best_green`) |

---

## 2. Per-Module / Per-Responsibility Cost Breakdown (`best_green`)

| Module / File | Responsibility | Measured Cost | Why Irreducible Under Current Contract |
| :--- | :--- | :--- | :--- |
| `<path/to/module>` | `<core responsibility>` | `<lines / ms / bytes>` | `<required invariant, export, or safety guard>` |

---

## 3. Explicit Conflict Map

> [!IMPORTANT]
> Never silently weaken permanent invariants, anti-gaming guards, or the original target metric post-hoc to fabricate a pass. Escalate the concrete trade-off below for an explicit owner decision.

| Remaining Gap to Original Target | Conflicting Invariant / Feature / Quality Guard | Relaxation Required to Go Further | Owner Decision Needed |
| :--- | :--- | :--- | :--- |
| `<e.g., +258 lines above 580 target>` | `<e.g., 100% CLI flag parity + anti-minification line-length guard>` | `<e.g., drop legacy command X or accept 838 lines>` | `<Approve trade-off / close at best_green>` |
