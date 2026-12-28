# MarshAI Dashboard Extension (VS Code / Cursor / Windsurf)

Lightweight cross-IDE Activity Bar side-pane wrapper (`marshai.dashboardView`) for **VS Code**, **Cursor**, and **Windsurf**.

## Features

- Spawns a loopback-only `marshai ui --port 0 --host 127.0.0.1` instance bound to `127.0.0.1` with automatic `MARSHAI_HOST` detection (`cursor`, `windsurf`, or `vscode`) so file clicks open natively via `cursor://file/...` or `vscode://file/...`.
- Strict Webview Content-Security-Policy (`frame-src http://127.0.0.1:<port>` + per-render cryptographic nonce).
- Workspace-contained `openFile` & `workbench.action.chat.open` message handlers, plus automatic server teardown on deactivate.

## Development / Packaging

```bash
cd plugins/vscode-extension
npx tsc -p tsconfig.json
# Package into .vsix when publishing:
npx @vscode/vsce package
```

Version and `assets/logo.svg` stay synced with the repository root via `pnpm sync:plugins`.
