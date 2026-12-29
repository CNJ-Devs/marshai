---
description: Create or coordinate a persistent multi-agent MarshAI Legion with isolated worktrees and a shared board
argument-hint: "<goal or legion action>"
---

Coordinate a MarshAI Legion for `$ARGUMENTS`:

1. Inspect existing Legions with `marshai_mission(action="list")` or create one with `marshai_mission(action="create", title=..., goal=..., cwd=...)`.
2. Add specialized workers with `marshai_mission(action="add", ...)` using `workspace: "share"` or `"branch"` for concurrent file editors and `"inherit"` for read-only reviewers.
3. Track milestones with `marshai_mission(action="plan", ...)` and monitor collaboration via `marshai_board(action="read")` or background `marshai legion wait <legion_id> --since <seq>`.
4. Finish cleanly via `marshai_mission(action="finish", ...)` once all workers report `[done]` and verification passes.
