---
description: Create or coordinate a persistent multi-agent MarshAI Legion with isolated worktrees and a shared board
---

Use the MarshAI MCP tools to coordinate a multi-agent Legion for `$ARGUMENTS`:

1. Call `marshai_mission(action="list")` or `marshai_mission(action="create", title=..., goal=..., cwd=...)` to open a Legion in the current repository.
2. Add specialized workers via `marshai_mission(action="add", ...)` — use `workspace: "share"` or `"branch"` for concurrent file editors, and `"inherit"` for read-only reviewers.
3. Track progress via `marshai_mission(action="plan", ...)` and wait cleanly via `marshai legion wait <legion_id> --since <seq>` in the background (or `marshai_board(action="read")`).
4. Finish cleanly via `marshai_mission(action="finish", ...)` once all workers report `[done]` and verification passes.
