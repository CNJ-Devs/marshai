import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { createDefaultHostRegistry, resolveEditorScheme } from "../src/hosts/index.js";
import { evaluateCursorHook } from "../src/hosts/hooks.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createMarshaiServer } from "../src/server.js";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { startDashboardHttpServer } from "../src/ui/http-server.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import {
  buildEditorDeepLink,
  editorSchemeOpenLabel,
  isAllowedEditorUri,
} from "../ui/src/utils.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-pr30-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Unified editor_scheme File-Jump, Cursor/OpenCode/VS Code IDE Packs (PR #30)", () => {
  it("builds strict allowlisted editor deep-links for Cursor, VS Code, Insiders, and Zed while rejecting unsafe paths", () => {
    expect(buildEditorDeepLink("cursor", "/Users/dev/my repo/src/a.ts", 42)).toBe(
      "cursor://file/Users/dev/my%20repo/src/a.ts:42"
    );
    expect(buildEditorDeepLink("vscode", "/Users/dev/app/index.ts")).toBe(
      "vscode://file/Users/dev/app/index.ts"
    );
    expect(buildEditorDeepLink("vscode-insiders", "C:\\Users\\dev\\my app\\x.ts", 7)).toBe(
      "vscode-insiders://file/C:/Users/dev/my%20app/x.ts:7"
    );
    expect(buildEditorDeepLink("zed", "/workspace/src/main.rs", 12)).toBe(
      "zed://file/workspace/src/main.rs:12"
    );

    // Non-URI schemes return null
    expect(buildEditorDeepLink("antigravity-pane", "/workspace/a.ts")).toBeNull();
    expect(buildEditorDeepLink("copy", "/workspace/a.ts")).toBeNull();

    // Unsafe paths rejected
    expect(buildEditorDeepLink("cursor", "relative/file.ts")).toBeNull();
    expect(buildEditorDeepLink("cursor", "//server/share/file.ts")).toBeNull();
    expect(buildEditorDeepLink("cursor", "/Users/dev/../../etc/passwd")).toBeNull();
    expect(buildEditorDeepLink("cursor", "/Users/dev/a\0b.ts")).toBeNull();
    expect(buildEditorDeepLink("cursor", "/")).toBeNull();

    // Invalid line numbers are ignored safely
    expect(buildEditorDeepLink("vscode", "/a/b.ts", 0)).toBe("vscode://file/a/b.ts");
    expect(buildEditorDeepLink("vscode", "/a/b.ts", -5)).toBe("vscode://file/a/b.ts");
    expect(buildEditorDeepLink("vscode", "/a/b.ts", 1.5)).toBe("vscode://file/a/b.ts");

    // URI allowlist rejects non-editor schemes, query/hash, traversal, and control chars
    expect(isAllowedEditorUri("cursor://file/a/b.ts")).toBe(true);
    expect(isAllowedEditorUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedEditorUri("file:///etc/passwd")).toBe(false);
    expect(isAllowedEditorUri("https://example.com")).toBe(false);
    expect(isAllowedEditorUri("cursor://file/a/../etc/passwd")).toBe(false);
    expect(isAllowedEditorUri("cursor://file/a/b.ts?foo=1")).toBe(false);
    expect(isAllowedEditorUri("cursor://file/a/b.ts#frag")).toBe(false);
    expect(isAllowedEditorUri("ZED://FILE/")).toBe(false);
    expect(isAllowedEditorUri("ZED://FILE/a/b.ts")).toBe(true);

    expect(editorSchemeOpenLabel("cursor")).toBe("Open in Cursor");
    expect(editorSchemeOpenLabel("vscode")).toBe("Open in VS Code");
    expect(editorSchemeOpenLabel("zed")).toBe("Open in Zed");

    // MARSHAI_HOST=vscode-insiders resolves to vscode adapter with vscode-insiders editor scheme
    const hostRegistry = createDefaultHostRegistry();
    expect(resolveEditorScheme(hostRegistry, { env: { MARSHAI_HOST: "vscode-insiders" } })).toBe(
      "vscode-insiders"
    );
    expect(resolveEditorScheme(hostRegistry, { env: { MARSHAI_HOST: "vscode" } })).toBe("vscode");
  });

  it("surfaces host editor_scheme in marshai_dashboard bootstrap payload and HTTP /api/health", async () => {
    const home = makeTempDir("marshai-scheme-home-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. MCP server resolves Cursor editor_scheme into marshai_dashboard bootstrap
    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { MARSHAI_HOST: "cursor" },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "Cursor IDE", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({ name: "marshai_dashboard", arguments: {} });
      const sc = res.structuredContent as { editor_scheme?: string };
      expect(sc.editor_scheme).toBe("cursor");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // 2. HTTP dashboard /api/health surfaces editor_scheme cleanly
    const service = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      mode: "http",
      runtimeInfoFn: () => inspectServerRuntime(),
      editorSchemeFn: () => "vscode-insiders",
    });
    const httpSrv = await startDashboardHttpServer({
      service,
      host: "127.0.0.1",
      port: 0,
      htmlLoader: () => "<html><body>MarshAI</body></html>",
    });
    try {
      const healthRes = await fetch(`${httpSrv.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const body = (await healthRes.json()) as { ok: boolean; mode: string; editor_scheme: string };
      expect(body).toEqual({ ok: true, mode: "http", editor_scheme: "vscode-insiders", can_mutate_legions: false });
    } finally {
      await httpSrv.close();
    }
  });

  it("evaluates Cursor beforeSubmitPrompt & stop hooks safely with fail-open continue:true and loop_count guard", () => {
    const home = makeTempDir("marshai-cursor-hook-home-");
    const repo = makeTempDir("marshai-cursor-hook-repo-");
    saveConfig(getDefaultConfig(), path.join(home, "config.json"));

    // 1. First call seeds baseline and always allows submission
    expect(
      evaluateCursorHook(
        JSON.stringify({ hook_event_name: "beforeSubmitPrompt", conversation_id: "cur_1" }),
        { marshaiHome: home }
      )
    ).toEqual({ continue: true });

    // 2. Save a completed task
    const task: TaskRecord = {
      taskId: "tsk_20261228T030001Z_cur001",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-28T03:00:01.000Z",
      updatedAt: "2026-12-28T03:00:09.000Z",
      logPath: path.join(home, "tasks", "tsk_20261228T030001Z_cur001", "output.log"),
      outputPath: path.join(home, "tasks", "tsk_20261228T030001Z_cur001", "last-message.txt"),
      result: {
        status: "completed",
        summary: "Refactored editor links",
        changed_files: [],
        commands_run: [],
        blockers: [],
        next_steps: [],
      },
    };
    saveTask(task, home);

    // 3. Recursive stop (loop_count > 0 or non-numeric string) returns {} WITHOUT advancing cursor
    expect(
      evaluateCursorHook(
        JSON.stringify({ hook_event_name: "stop", conversation_id: "cur_1", loop_count: 1 }),
        { marshaiHome: home }
      )
    ).toEqual({});
    expect(
      evaluateCursorHook(
        JSON.stringify({ hook_event_name: "stop", conversation_id: "cur_1", loop_count: "1" }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 4. beforeSubmitPrompt emits continue:true + user_message digest
    const promptRes = evaluateCursorHook(
      JSON.stringify({ hook_event_name: "beforeSubmitPrompt", conversation_id: "cur_1" }),
      { marshaiHome: home }
    );
    expect(promptRes.continue).toBe(true);
    expect(promptRes.user_message).toContain("tsk_20261228T030001Z_cur001");
    expect(promptRes.user_message).toContain("Refactored editor links");

    // 5. Repeat call deduplicates to { continue: true }
    expect(
      evaluateCursorHook(
        JSON.stringify({ hook_event_name: "beforeSubmitPrompt", conversation_id: "cur_1" }),
        { marshaiHome: home }
      )
    ).toEqual({ continue: true });

    // 6. Malformed JSON fails open with { continue: true }
    expect(evaluateCursorHook("{broken", { marshaiHome: home })).toEqual({ continue: true });

    // 7. Verify plugins/cursor/.cursor/hooks.json uses CLI command (no CWD-relative script path)
    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugins", "cursor", ".cursor", "hooks.json"), "utf8")
    ) as {
      version: number;
      hooks: {
        beforeSubmitPrompt: Array<{ command: string }>;
        stop: Array<{ command: string }>;
      };
    };
    expect(hooksJson.version).toBe(1);
    expect(hooksJson.hooks.beforeSubmitPrompt[0]?.command).toBe("marshai hook cursor");
    expect(hooksJson.hooks.stop[0]?.command).toBe("marshai hook cursor");
    const cursorManifest = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "plugins", "cursor", ".cursor-plugin", "plugin.json"),
        "utf8"
      )
    ) as { rules?: string; hooks?: string };
    expect(cursorManifest.rules).toBe("./.cursor/rules/");
    expect(cursorManifest.hooks).toBe("./.cursor/hooks.json");
    expect(
      fs.existsSync(path.join(REPO_ROOT, "plugins", "cursor", ".cursor", "rules", "marshai.mdc"))
    ).toBe(true);
  });

  it("loads OpenCode V2 plugin cleanly, preserves `this` receiver on ctx.client.app.log, and exports single plugin symbol", async () => {
    const pluginPath = path.join(
      REPO_ROOT,
      "plugins",
      "opencode",
      ".opencode",
      "plugins",
      "marshai.js"
    );
    const mod = (await import(pathToFileURL(pluginPath).href)) as Record<string, unknown> & {
      MarshaiPlugin: (ctx: unknown) => Promise<Record<string, (input: unknown, output: unknown) => Promise<void>>>;
    };
    // Single named export prevents older OpenCode loaders from double-registering default + named.
    expect(Object.keys(mod)).toEqual(["MarshaiPlugin"]);

    const logs: unknown[] = [];
    class FakeOpenCodeApp {
      readonly _client = { tag: "real-sdk-receiver" };
      log(entry: unknown) {
        if (!this || this._client?.tag !== "real-sdk-receiver") {
          throw new TypeError("Detached `this` on App.prototype.log");
        }
        logs.push(entry);
        return Promise.resolve();
      }
    }
    const hooks = await mod.MarshaiPlugin({
      client: {
        app: new FakeOpenCodeApp(),
      },
    });
    expect(typeof hooks["tool.execute.after"]).toBe("function");

    // Background marshai_run triggers structured info log
    await hooks["tool.execute.after"]!(
      { tool: "marshai_marshai_run" },
      { output: JSON.stringify({ status: "running", task_id: "tsk_oc_1" }) }
    );
    // Wargame creation triggers structured Legion info log
    await hooks["tool.execute.after"]!(
      { tool: "marshai_marshai_wargame" },
      { output: JSON.stringify({ legion: { legionId: "lgn_wg_1" } }) }
    );
    // Unrelated tool is ignored
    await hooks["tool.execute.after"]!(
      { tool: "read_file" },
      { output: JSON.stringify({ status: "running", task_id: "tsk_ignored" }) }
    );
    // Non-JSON output fails open cleanly
    await hooks["tool.execute.after"]!({ tool: "marshai_run" }, { output: "not-json" });

    expect(logs).toHaveLength(2);
    expect((logs[0] as { body: { extra: { task_id: string } } }).body.extra.task_id).toBe("tsk_oc_1");
    expect((logs[1] as { body: { extra: { legion_id: string } } }).body.extra.legion_id).toBe("lgn_wg_1");
    expect(
      fs.existsSync(
        path.join(REPO_ROOT, "plugins", "opencode", ".opencode", "commands", "legion.md")
      )
    ).toBe(true);
  });

  it("typechecks the cross-IDE VS Code / Cursor / Windsurf extension shell cleanly with zero extra root deps", () => {
    const extDir = path.join(REPO_ROOT, "plugins", "vscode-extension");
    const extPkg = JSON.parse(fs.readFileSync(path.join(extDir, "package.json"), "utf8")) as {
      name: string;
      capabilities?: { untrustedWorkspaces?: { supported?: boolean } };
      contributes: {
        views: { marshai: Array<{ id: string; type: string }> };
        configuration: {
          properties: {
            "marshai.command": { scope?: string };
            "marshai.interactive": { scope?: string };
          };
        };
      };
    };
    expect(extPkg.name).toBe("marshai-dashboard");
    expect(extPkg.capabilities?.untrustedWorkspaces?.supported).toBe(false);
    expect(extPkg.contributes.configuration.properties["marshai.command"].scope).toBe("application");
    expect(extPkg.contributes.configuration.properties["marshai.interactive"].scope).toBe("application");
    expect(extPkg.contributes.views.marshai[0]?.id).toBe("marshai.dashboardView");
    expect(fs.existsSync(path.join(extDir, "assets", "logo.svg"))).toBe(true);

    // Typecheck standalone extension with repo's existing TypeScript compiler
    const tscBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
    execFileSync(tscBin, ["-p", path.join(extDir, "tsconfig.json"), "--noEmit"], {
      stdio: "pipe",
    });
  });
});
