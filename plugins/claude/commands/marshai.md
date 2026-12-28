---
description: Delegate a deterministic coding, audit, or review task to a swappable MarshAI CLI executor
argument-hint: "[executor] <task specification>"
---

Use the MarshAI MCP tools to act as Commander:

1. Call `marshai_list` to inspect available executors, active routing policy, and current workspace roots.
2. Dispatch the user's request `$ARGUMENTS` via `marshai_run` (using `worktree: true` for isolated implementation tasks, or `marshai_review` for code reviews).
3. Respect the Context Firewall: summarize structured results (`status`, `summary`, `changed_files`, `blockers`, `next_steps`) instead of dumping raw logs.
4. For long-running tasks, use background `marshai wait <task_id>` or await channel notifications (`<channel source="marshai">`).
