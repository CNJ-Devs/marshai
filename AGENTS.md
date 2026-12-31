# MarshAI Agent Instructions

Command swappable CLI coding agents (Codex, Claude Code, Antigravity, OpenCode, Cursor) through one MCP server and companion Agent Skill.

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Core Invariants

- Preserve 100% backward compatibility and Context Firewall behavior on the existing 6 MCP tools (`marshai_list`, `marshai_run`, `marshai_resume`, `marshai_review`, `marshai_status`, `marshai_cancel`).
- Keep stdout clean in stdio-critical modules (`src/server.ts`, `src/runner.ts`, `src/store.ts`, `src/adapters/*`, `src/ui/*`, `src/legion/*`): never call `console.log()` there.
- Keep third-party runtime `dependencies` strictly minimal. Allow lightweight, pure protocol SDKs and first-party shared foundations in `dependencies` when the CLI or MCP server needs them at runtime. Keep UI packages and build, bundling, and test tooling in `devDependencies`.
- Enforce path-traversal and symlink containment under `MARSHAI_HOME` for all task, log, and legion state access.
- Delegate CLI capability probing, dynamic model discovery, and host detection to `exogent` and `endogent`: never maintain hardcoded model catalogs in MarshAI source, never duplicate Exogent-managed permission flags in MarshAI wrappers, and isolate adapter unit tests from live host `PATH` binaries.

## Verification Commands

- `pnpm verify` — Full MarshAI static, typecheck, build, dist, unit/compat, and built-artifact E2E verification.
- `pnpm gates` — Run `trust-gates` zero-copy monotonic ratchet (`.trust-gates/config.json`) and emit `.trust-gates/runtime/receipt.json` (`--human-approved` required for authorized gate changes).
- `pnpm test` / `pnpm test:e2e` — Unit/compat suite and built-artifact stdio MCP E2E suite.
- `pnpm check:static --prebuild` / `pnpm typecheck` — Fast L0 checks.
