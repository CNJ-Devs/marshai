import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";

const VIEW_ID = "marshai.dashboardView";
const STARTUP_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const MAX_STARTUP_BUF_CHARS = 8_192;
const LOOPBACK_URL_RE = /MarshAI Dashboard listening at (http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5})/;

function detectHostEnvId(appName: string): string {
  const lower = appName.toLowerCase();
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("windsurf")) return "windsurf";
  if (lower.includes("insiders")) return "vscode-insiders";
  return "vscode";
}

function resolveMarshaiHome(): string {
  const envHome = process.env.MARSHAI_HOME?.trim();
  return envHome || path.join(os.homedir(), ".config", "marshai");
}

function isContainedInRoot(rootPath: string, canonicalTarget: string): boolean {
  try {
    const rootStat = fs.lstatSync(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    const canonicalRoot = fs.realpathSync.native(rootPath);
    const rel = path.relative(canonicalRoot, canonicalTarget);
    return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Validates that `absPath` is a non-symlink regular file strictly inside either an active
 * VS Code workspace folder OR MarshAI's own `tasks/` / `worktrees/` directories under `MARSHAI_HOME`.
 */
function resolveAllowedFileToOpen(absPath: string): string | null {
  if (!absPath || absPath.includes("\0") || !path.isAbsolute(absPath)) return null;
  let canonicalTarget: string;
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    canonicalTarget = fs.realpathSync.native(absPath);
  } catch {
    return null;
  }

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (isContainedInRoot(folder.uri.fsPath, canonicalTarget)) {
      return canonicalTarget;
    }
  }

  const marshaiHome = resolveMarshaiHome();
  let homeSafe = false;
  try {
    const homeStat = fs.lstatSync(marshaiHome);
    homeSafe = !homeStat.isSymbolicLink() && homeStat.isDirectory();
  } catch {
    homeSafe = false;
  }
  if (
    homeSafe &&
    (isContainedInRoot(path.join(marshaiHome, "tasks"), canonicalTarget) ||
      isContainedInRoot(path.join(marshaiHome, "worktrees"), canonicalTarget))
  ) {
    return canonicalTarget;
  }
  return null;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function resolveUserScopedCommand(): { command: string; interactive: boolean } {
  // Strictly read application/user global config — NEVER allow repository .vscode/settings.json to override command!
  const config = vscode.workspace.getConfiguration("marshai");
  const cmdInspect = config.inspect<string>("command");
  const rawCmd =
    (typeof cmdInspect?.globalValue === "string" && cmdInspect.globalValue.trim()) ||
    (typeof cmdInspect?.defaultValue === "string" && cmdInspect.defaultValue.trim()) ||
    "marshai";
  const command =
    process.platform === "win32" && rawCmd === "marshai" ? "marshai.cmd" : rawCmd;

  const interInspect = config.inspect<boolean>("interactive");
  const interactive =
    typeof interInspect?.globalValue === "boolean"
      ? interInspect.globalValue
      : typeof interInspect?.defaultValue === "boolean"
        ? interInspect.defaultValue
        : true;

  return { command, interactive };
}

class MarshaiDashboardViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | null = null;
  private viewDisposables: vscode.Disposable[] = [];
  private child: ChildProcess | null = null;
  private serverUrl: string | null = null;
  private startingPromise: Promise<string> | null = null;
  private bridgeToken: string = crypto.randomBytes(16).toString("hex");

  hasResolvedView(): boolean {
    return this.view !== null;
  }

  private disposeViewListeners(): void {
    for (const d of this.viewDisposables.splice(0)) {
      try {
        d.dispose();
      } catch {
        // Ignore disposal errors.
      }
    }
  }

  private async ensureServer(): Promise<string> {
    if (this.serverUrl && this.child && this.child.exitCode === null && !this.child.killed) {
      return this.serverUrl;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const { command: cmd, interactive } = resolveUserScopedCommand();
    const hostId = detectHostEnvId(vscode.env.appName);

    this.startingPromise = new Promise<string>((resolve, reject) => {
      const args = [
        "ui",
        "--port",
        "0",
        "--host",
        "127.0.0.1",
        ...(interactive ? ["--interactive"] : []),
      ];
      const proc = spawn(cmd, args, {
        cwd: os.homedir(),
        env: {
          ...process.env,
          MARSHAI_HOST: hostId,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = proc;

      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";

      const onStdout = (chunk: Buffer) => {
        if (settled) return;
        if (stdoutBuf.length < MAX_STARTUP_BUF_CHARS) {
          stdoutBuf += chunk.toString("utf8").slice(0, MAX_STARTUP_BUF_CHARS - stdoutBuf.length);
        }
        const match = LOOPBACK_URL_RE.exec(stdoutBuf);
        if (match?.[1]) {
          finish(null, match[1]);
        }
      };

      const onStderr = (chunk: Buffer) => {
        if (settled) return;
        if (stderrBuf.length < 2048) {
          stderrBuf += chunk.toString("utf8").slice(0, 2048 - stderrBuf.length);
        }
      };

      const finish = (err: Error | null, url?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stdout?.off("data", onStdout);
        proc.stderr?.off("data", onStderr);
        this.startingPromise = null;
        if (err || !url) {
          this.stopServer(proc);
          reject(err ?? new Error("Failed to start MarshAI UI server."));
        } else {
          this.serverUrl = url;
          resolve(url);
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timed out waiting for \`${cmd} ui\` to bind on 127.0.0.1.`));
      }, STARTUP_TIMEOUT_MS);

      proc.stdout?.on("data", onStdout);
      proc.stderr?.on("data", onStderr);

      proc.on("error", (err) => {
        finish(new Error(`Could not spawn "${cmd}": ${err.message}`));
      });

      proc.on("exit", (code) => {
        if (!settled) {
          finish(new Error(`"${cmd} ui" exited early (code ${String(code)}): ${stderrBuf.trim()}`));
        } else if (this.child === proc) {
          this.serverUrl = null;
          this.child = null;
        }
      });
    });

    return this.startingPromise;
  }

  private stopServer(target?: ChildProcess | null): void {
    const proc = target ?? this.child;
    if (!target || this.child === target) {
      this.child = null;
      this.serverUrl = null;
    }
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Ignore SIGKILL errors.
            }
          }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    this.disposeViewListeners();
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((raw) => {
        void this.handleWebviewMessage(raw);
      }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = null;
          this.disposeViewListeners();
        }
      })
    );
    await this.render();
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as { type?: string; path?: string; line?: number; prompt?: string };

    try {
      if (msg.type === "refresh") {
        await this.render();
        return;
      }
      if (msg.type === "openExternal" && this.serverUrl) {
        await vscode.env.openExternal(vscode.Uri.parse(this.serverUrl));
        return;
      }
      if (msg.type === "openFile" && typeof msg.path === "string") {
        const safePath = resolveAllowedFileToOpen(msg.path);
        if (!safePath) {
          void vscode.window.showErrorMessage(
            "MarshAI refused to open a path outside the active workspace or MARSHAI_HOME."
          );
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(safePath));
        const lineNum =
          typeof msg.line === "number" && Number.isInteger(msg.line) && msg.line >= 1
            ? msg.line - 1
            : 0;
        await vscode.window.showTextDocument(doc, {
          preview: true,
          selection: new vscode.Range(lineNum, 0, lineNum, 0),
        });
        return;
      }
      if (msg.type === "sendToChat" && typeof msg.prompt === "string" && msg.prompt.trim()) {
        await vscode.commands.executeCommand("workbench.action.chat.open", {
          query: msg.prompt.trim().slice(0, 4000),
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`MarshAI dashboard action failed: ${detail}`);
    }
  }

  async render(): Promise<void> {
    const targetView = this.view;
    if (!targetView) return;
    const nonce = crypto.randomBytes(16).toString("hex");
    this.bridgeToken = crypto.randomBytes(16).toString("hex");

    if (!vscode.workspace.isTrusted) {
      targetView.webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
</head>
<body style="padding:14px;font-family:var(--vscode-font-family);color:var(--vscode-foreground);font-size:12px;">
  <strong>Workspace trust required</strong>
  <p>Trust this workspace to launch the local MarshAI dashboard.</p>
</body>
</html>`;
      return;
    }

    try {
      const url = await this.ensureServer();
      if (this.view !== targetView) return;
      const parsed = new URL(url);
      const origin = parsed.origin;
      parsed.searchParams.set("bridge", "vscode");
      parsed.searchParams.set("token", this.bridgeToken);
      const safeUrl = escapeHtmlAttr(parsed.toString());
      const safeOriginJson = JSON.stringify(origin);
      const safeTokenJson = JSON.stringify(this.bridgeToken);
      targetView.webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--vscode-sideBar-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
    .shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
    .bar { display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 11px; }
    .bar button { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 2px 7px; cursor: pointer; font-size: 11px; }
    iframe { flex: 1; width: 100%; height: 100%; border: 0; }
  </style>
</head>
<body>
  <div class="shell">
    <div class="bar">
      <button id="refreshBtn" type="button">Reload</button>
      <button id="openBtn" type="button">Browser</button>
    </div>
    <iframe src="${safeUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>
  </div>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const expectedOrigin = ${safeOriginJson};
    const expectedToken = ${safeTokenJson};
    document.getElementById("refreshBtn")?.addEventListener("click", () => vscodeApi.postMessage({ type: "refresh" }));
    document.getElementById("openBtn")?.addEventListener("click", () => vscodeApi.postMessage({ type: "openExternal" }));
    window.addEventListener("message", (event) => {
      if (event.origin !== expectedOrigin) return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.token !== expectedToken) return;
      if (data.type === "marshai:openFile" && typeof data.path === "string") {
        vscodeApi.postMessage({ type: "openFile", path: data.path, line: data.line });
      } else if (data.type === "marshai:sendToChat" && typeof data.prompt === "string") {
        vscodeApi.postMessage({ type: "sendToChat", prompt: data.prompt });
      }
    });
  </script>
</body>
</html>`;
    } catch (err) {
      if (this.view !== targetView) return;
      const msg = escapeHtmlAttr(err instanceof Error ? err.message : String(err));
      targetView.webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { padding: 14px; font-family: var(--vscode-font-family); color: var(--vscode-foreground); font-size: 12px; }
    button { margin-top: 10px; padding: 4px 10px; cursor: pointer; }
  </style>
</head>
<body>
  <strong>MarshAI Dashboard unavailable</strong>
  <p>${msg}</p>
  <p>Install MarshAI globally (<code>npm install -g marshai</code>) or set <code>marshai.command</code> in user settings.</p>
  <button id="retryBtn" type="button">Retry</button>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    document.getElementById("retryBtn")?.addEventListener("click", () => vscodeApi.postMessage({ type: "refresh" }));
  </script>
</body>
</html>`;
    }
  }

  dispose(): void {
    this.disposeViewListeners();
    this.view = null;
    this.stopServer();
  }
}

let activeProvider: MarshaiDashboardViewProvider | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const provider = new MarshaiDashboardViewProvider();
  activeProvider = provider;

  context.subscriptions.push(
    provider,
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("marshai.openDashboard", async () => {
      const alreadyResolved = provider.hasResolvedView();
      await vscode.commands.executeCommand("workbench.view.extension.marshai");
      if (alreadyResolved) {
        await provider.render();
      }
    }),
    vscode.commands.registerCommand("marshai.refreshDashboard", async () => {
      await provider.render();
    })
  );
}

export function deactivate(): void {
  activeProvider?.dispose();
  activeProvider = null;
}
