# MarshAI Externalized Governance Policy Pack

MarshAI separates **Execution Mechanism** (routing, `run`/`resume`/`review`/`wait`/`cancel`, worktree isolation, recursion guards, structured output schemas) from **Governance Policy** (protected paths, review triggers, blast-radius limits, and bidirectional evolution rules).

## Policy Precedence (Highest to Lowest)

1. Repository overrides come from `<repo>/.marshai-gate.json`.
2. The user layer comes from `$MARSHAI_GATE_POLICY` or `<MARSHAI_HOME>/gate-policy.json`. The environment values `off`, `none`, and `disabled` set the user layer’s `enabled` flag to false.
3. The bundled policy in `policies/default-gate.json` supplies the defaults. A layer with `extends: "none"` replaces inherited pattern lists and still participates in ratchet comparisons.

Repository policy paths must be free of symlinks from the checkout root to the leaf, on disk and in the Git index and commit tree. An external user policy must be a regular file. OS parent aliases such as macOS `/var` and `/tmp` are supported. Invalid or symlinked policies require human approval.

---

## Bidirectional Governance Loop

### 1. Dispatch vs. Independent Review (Three-Way Separation)
- **Execute** deterministic specs in worker sessions (`marshai_run` / `marshai_resume` / `marshai_wait`). For Codex, Claude Code, and Antigravity, the orchestrator creates the detached checkout for `worktree: true` and reuses it on resume.
- **Adjudicate** using deterministic verification receipts (e.g., `pnpm verify`) plus an independent read-only `marshai_review` session (preferring a different/cross-model executor than the author) whenever `review_gate.required` is `true`:
  - `alwaysRequireReview: true` in `.marshai-gate.json` (recommended for high-risk infra repos)
  - `protectedPaths` hit (tests, CI, gate scripts, Docker/Compose, infra, SQL/migration/backup/restore)
  - `new_files` (`--diff-filter=A` or untracked files)
  - `antiBypassPatterns` added in diffs
  - `blastRadius` exceeded (`maxFiles`, `maxChangedLines`, deletions/renames)
  - Execution signals (`resume`, failures/timeouts, `partial`/`blocked`, `blockers`)

### 2. Receipt Verification & Monotonic Ratchet
- Verification receipts bind test/E2E outcomes to `git_head` and `working_tree_hash` (including untracked files).
- Verification writes receipts atomically. `MARSHAI_RECEIPT_PATH` rejects symlink destinations and symlink segments inside the repository. In-repo destinations must be Git-ignored.
- The ratchet compares launch, commit, staged, and working policies. Disabling checks, removing patterns, raising blast-radius limits, or deleting an active policy requires explicit human approval. Deleting, moving outside a configured boundary, or leaving an unresolved conflict on a test or gate script also requires approval.
- Pure tightening passes the ratchet. Configured anti-bypass matches on added lines trigger review. Independent read-only `marshai_review` evaluates semantic test quality, including whether helper extraction preserves coverage.

### 3. Three-Track Bidirectional Evolution (Human-Only Gate Authority)
1. **Track 1 — Feature / Fix Tasks**: Run only the current locked stable gates. If review spots a blind spot, emit a passive `GATE_PROPOSAL:` entry in `next_steps` — **never** add or rewrite gates mid-task.
2. **Track 2 — Dedicated Gate Upgrade Tasks (Fault-Driven Admission)**: Only after collecting real fault samples or escaped incidents, open a dedicated task/PR with explicit human authorization. New gates must remain low-frequency, derive strictly from concrete real **fault fixtures** (never coincidental properties of existing code), and pass a red-to-green **fault-injection check**.
3. **Track 3 — Dedicated Gate Reviews & Negative Pruning**: Review gate edits strictly on (a) target fault-fixture catch rate, (b) daily false-positive/runtime (`budget_ms`) cost, (c) whether complexity pays for itself (including reverse-ablation pruning of slow/redundant checks), and (d) a mandatory **false-positive check against legitimate future extensions**. Every gate change (add/modify/delete/prune) requires explicit **human authorization**.

---

## Reversibility & Rollback Tiers

| Tier | Scope | Handling |
| :--- | :--- | :--- |
| **A — Reversible** | Code refactors, unit tests, docs, pure tightening of `protectedPaths` | Standard branch + `pnpm verify` + `marshai_review` when triggered |
| **B — Stateful / Shared Contract** | `.marshai-gate.json`, schemas, lockfiles, MCP tool schemas | Strict receipt check + compatibility check + clean rollback commit plan |
| **C — Irreversible / High Risk** | Live infra (`Caddyfile`, Terraform, Compose prod), DB migrations (`*.sql`), `backup`/`restore` scripts, auth/credentials | Mandatory `alwaysRequireReview: true` / full `marshai_review` + human confirmation before applying or deleting |
