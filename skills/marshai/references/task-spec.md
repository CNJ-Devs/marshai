# MarshAI Deterministic Task Spec Template

When calling `marshai_run`, compile the agreed design into the following structure. Keep it concise, concrete, and free of conversational noise.

```markdown
## Goal
<1-3 sentences describing the exact behavioral outcome or bug fix.>

## Target Files & References
- `<path/to/file.ts>`: <what to modify or add; cite symbol names>
- `<path/to/existing-pattern.ts>`: <reference pattern to follow>

## Constraints & Non-goals
- Do NOT modify unrelated files or refactor outside scope.
- Pre-Implementation Gate Alignment: confirm any conflicts with existing gates/tests or new redlines with the human BEFORE implementation starts (locking the new baseline separately first); do NOT modify or relax locked gates mid-task.
- Keep existing public APIs/comments intact unless specified.
- <any project-specific constraints>

## Verification
Run the following commands and report exact outcomes:
- `<e.g. pnpm typecheck>`
- `<e.g. pnpm test -- path/to/test>`

## Escalation Rule
If any prerequisite file, dependency, locked gate, or assumption in this spec conflicts with the repository, STOP immediately and return `status: "blocked"` (or `"partial"`) explaining the mismatch in `blockers` rather than guessing or modifying gates unilaterally.
```
