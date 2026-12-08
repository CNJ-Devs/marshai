# MarshAI Externalized Governance Policy Pack

MarshAI separates **Execution Mechanism** (routing, `run`/`resume`/`review`/`wait`/`cancel`, worktree isolation, recursion guards, structured output schemas) from **Governance Policy** (protected paths, review triggers, blast-radius limits, and bidirectional evolution rules).

## Policy Precedence (Highest to Lowest)

1. **Repository override**: `<repo>/.marshai-gate.json`
2. **User external policy**: `$MARSHAI_GATE_POLICY` (file path, or `"off"` / `"none"` / `"disabled"` to disable) or `<MARSHAI_HOME>/gate-policy.json` (defaults to `~/.config/marshai/gate-policy.json`)
3. **Bundled external default policy**: `policies/default-gate.json` (shipped with `@cnj-devs/marshai`, preloaded into memory on startup)
4. **Explicit disable / replacement**: set `"enabled": false` in user/repo config or `MARSHAI_GATE_POLICY=off` (or `"extends": "none"` to replace inherited lists entirely)

> Note: The Monotonic Ratchet always inspects `git diff` against `HEAD` for `.marshai-gate.json`, tests, and critical gate scripts — attempting to sneak `"enabled": false` or `"extends": "none"` into a repo without prior commit history flags `gate_weakening` and requires explicit human approval.

---

## Bidirectional Governance Loop

### 1. Dispatch vs. Independent Review (Three-Way Separation)
- **Execute** deterministic specs in isolated worker sessions (`marshai_run` / `marshai_resume` / `marshai_wait`).
- **Adjudicate** using deterministic verification receipts (e.g., `pnpm verify`) plus an independent read-only `marshai_review` session (preferring a different/cross-model executor than the author) whenever `review_gate.required` is `true`:
  - `alwaysRequireReview: true` in `.marshai-gate.json` (recommended for high-risk infra repos)
  - `protectedPaths` hit (tests, CI, gate scripts, Docker/Compose, infra, SQL/migration/backup/restore)
  - `new_files` (`--diff-filter=A` or untracked files)
  - `antiBypassPatterns` added in diffs
  - `blastRadius` exceeded (`maxFiles`, `maxChangedLines`, deletions/renames)
  - Execution signals (`resume`, failures/timeouts, `partial`/`blocked`, `blockers`)

### 2. Receipt Verification & Monotonic Ratchet
- Verification receipts bind test/E2E outcomes to `git_head` and `working_tree_hash` (including untracked files).
- **Monotonic Ratchet (`gate_weakening`)**: pure tightening (`old ⊆ new`, `newThreshold <= oldThreshold`, non-decreasing assertions) is safe; removing `protectedPaths`, deleting/renaming tests or gate scripts out of boundary, reducing assertions in tests or critical gate scripts, or adding `.skip` raises `gate_weakening` and requires explicit human sign-off (never bundled inside feature PRs).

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
