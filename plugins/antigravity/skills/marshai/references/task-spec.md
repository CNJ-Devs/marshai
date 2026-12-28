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
- Keep existing public APIs/comments intact unless specified.
- <any project-specific constraints>

## Verification
Run the following commands and report exact outcomes:
- `<e.g. pnpm typecheck>`
- `<e.g. pnpm test -- path/to/test>`

## Escalation Rule
If any prerequisite file, dependency, test contract, or assumption in this spec conflicts with the repository, STOP immediately and return `status: "blocked"` (or `"partial"`) explaining the mismatch in `blockers` rather than guessing.
```
