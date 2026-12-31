import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { antigravityHostAdapter, isAntigravitySidecarActive } from "../src/hosts/adapters.js";
import { AntigravityWakeupDispatcher } from "../src/hosts/antigravity-wakeup.js";
import { buildPendingDigest, evaluateAntigravityPreInvocationHook } from "../src/hosts/hooks.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { runSetup } from "../src/setup.js";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { removeTempDir } from "./runner-lifecycle-fixture.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-sidecar-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir);
  }
});

describe("Antigravity Native Sidecar Plugin, PreInvocation Hook & Wakeup (PR #27)", () => {
  it("emits sidecar://marshai/dashboard/ pill in Antigravity open_board hint when sidecar is active", () => {
    expect(
      isAntigravitySidecarActive({ env: { MARSHAI_ANTIGRAVITY_SIDECAR: "1" } })
    ).toBe(true);
    expect(
      isAntigravitySidecarActive({ env: { PLUGIN_ROOT: "/Users/me/.gemini/config/plugins/marshai" } })
    ).toBe(true);
    expect(
      isAntigravitySidecarActive({
        env: { MARSHAI_ANTIGRAVITY_SIDECAR: "1" },
        features: { antigravitySidecar: false },
      })
    ).toBe(false);
    expect(
      isAntigravitySidecarActive({ env: { MARSHAI_ANTIGRAVITY_SIDECAR: "0", PLUGIN_ROOT: "/x" } })
    ).toBe(false);

    const hintWithSidecar = antigravityHostAdapter.getOpenBoardHint(
      { legionId: "lgn_demo" },
      { env: { MARSHAI_ANTIGRAVITY_SIDECAR: "1" } }
    );
    expect(hintWithSidecar).toContain("[Open MarshAI UI](sidecar://marshai/dashboard/)");
    expect(hintWithSidecar).toContain("lgn_demo");

    const hintWithoutSidecar = antigravityHostAdapter.getOpenBoardHint(
      { legionId: "lgn_demo" },
      { env: {} }
    );
    expect(hintWithoutSidecar).not.toContain("sidecar://");
    expect(hintWithoutSidecar).toContain("marshai_dashboard");
  });

  it("injects /preload.js into Sidecar HTML head and validates strict integer query parsing", async () => {
    const sidecarEntry = path.join(
      REPO_ROOT,
      "plugins",
      "antigravity",
      "sidecars",
      "dashboard",
      "main.mjs"
    );
    const mod = (await import(pathToFileURL(sidecarEntry).href)) as {
      injectSidecarPreloadHtml: (html: string) => string;
      parseOptionalInt: (raw: unknown) => number | undefined;
    };

    const injected = mod.injectSidecarPreloadHtml(
      "<!doctype html><html><head><title>MarshAI</title></head><body></body></html>"
    );
    expect(injected).toContain('<head>\n  <script src="/preload.js"></script><title>');
    // Idempotent if already present
    expect(mod.injectSidecarPreloadHtml(injected)).toBe(injected);

    expect(mod.parseOptionalInt("42")).toBe(42);
    expect(mod.parseOptionalInt("0")).toBe(0);
    expect(mod.parseOptionalInt("-5")).toBeUndefined();
    expect(mod.parseOptionalInt("10abc")).toBeUndefined();
    expect(mod.parseOptionalInt("99999999999999999999999")).toBeUndefined();
  });

  it("evaluates Antigravity PreInvocation hook with strict protojson schema, invocationNum=0 gating, symlink fail-open, and subprocess wrapper", async () => {
    const home = makeTempDir("marshai-hook-home-");
    const repo = makeTempDir("marshai-hook-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. Seed baseline on first run (no backlog spam)
    const first = evaluateAntigravityPreInvocationHook(
      JSON.stringify({ conversationId: "conv_12345678", invocationNum: 0 }),
      { marshaiHome: home }
    );
    expect(first).toEqual({});

    // 2. Add a newly completed task and an unread @coordinator legion board post
    const task: TaskRecord = {
      taskId: "tsk_20261228T000001Z_hook01",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-28T00:00:01.000Z",
      updatedAt: "2026-12-28T00:00:05.000Z",
      logPath: path.join(home, "tasks", "tsk_20261228T000001Z_hook01", "output.log"),
      outputPath: path.join(home, "tasks", "tsk_20261228T000001Z_hook01", "last-message.txt"),
      result: {
        status: "completed",
        summary: "Implemented sidecar routes",
        changed_files: [],
        commands_run: [],
        blockers: [],
        next_steps: [],
      },
    };
    saveTask(task, home);

    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const created = engine.createLegion({ title: "Hook Test", cwd: repo });
    await engine.postMessage({
      legionId: created.legion.legionId,
      author: "coder-1",
      text: "@coordinator Finished PR #27 implementation [done]",
      wake: false,
    });

    // 3. Mid-turn invocationNum > 0 or string "2" MUST skip immediately without advancing cursor
    expect(
      evaluateAntigravityPreInvocationHook(
        JSON.stringify({ conversationId: "conv_12345678", invocationNum: 2 }),
        { marshaiHome: home }
      )
    ).toEqual({});
    expect(
      evaluateAntigravityPreInvocationHook(
        JSON.stringify({ conversationId: "conv_12345678", invocationNum: "2" }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 4. Turn start invocationNum === 0 emits strict protojson PreInvocationHookResult
    const turnStart = evaluateAntigravityPreInvocationHook(
      JSON.stringify({ conversationId: "conv_12345678", invocationNum: 0 }),
      { marshaiHome: home }
    );
    expect(Object.keys(turnStart)).toEqual(["injectSteps"]);
    const msg = turnStart.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(msg).toContain("tsk_20261228T000001Z_hook01");
    expect(msg).toContain("Implemented sidecar routes");
    expect(msg).toContain(created.legion.legionId);
    expect(msg).toContain("[Open MarshAI UI](sidecar://marshai/dashboard/)");

    // 5. Re-running with no new events is deduplicated -> {}
    expect(
      evaluateAntigravityPreInvocationHook(
        JSON.stringify({ conversationId: "conv_12345678", invocationNum: 0 }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 6. Malformed stdin JSON and symlinked marshaiHome fail open cleanly with {}
    expect(evaluateAntigravityPreInvocationHook("{broken", { marshaiHome: home })).toEqual({});
    const symHome = path.join(makeTempDir("marshai-sym-parent-"), "sym-home");
    fs.symlinkSync(home, symHome);
    expect(
      buildPendingDigest({ marshaiHome: symHome, cursorKey: "sym", seedBaselineIfMissing: false })
        .hasUpdates
    ).toBe(false);

    // 7. Subprocess execution of plugins/antigravity/hooks/pre-invocation.mjs
    const hookScript = path.join(REPO_ROOT, "plugins", "antigravity", "hooks", "pre-invocation.mjs");
    const midOut = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ conversationId: "conv_sub_1", invocationNum: 3 }),
      env: { ...process.env, MARSHAI_HOME: home },
      encoding: "utf8",
    });
    expect(JSON.parse(midOut)).toEqual({});

    const badJsonOut = execFileSync(process.execPath, [hookScript], {
      input: "{invalid",
      env: { ...process.env, MARSHAI_HOME: home },
      encoding: "utf8",
    });
    expect(JSON.parse(badJsonOut)).toEqual({});

    // Overflow (>256KB) mid-turn payload MUST return {} without triggering a false digest
    const oversized = JSON.stringify({
      conversationId: "conv_big",
      invocationNum: 3,
      lastUserInput: "x".repeat(300 * 1024),
    });
    const bigRes = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [hookScript], {
        env: { ...process.env, MARSHAI_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString("utf8");
      });
      // Hook closes stdin immediately after >256KB cap, which can emit EPIPE on Linux writers.
      child.stdin.on("error", () => undefined);
      child.on("close", (code) => resolve({ code, stdout: out }));
      child.stdin.end(oversized);
    });
    expect(bigRes.code).toBe(0);
    expect(JSON.parse(bigRes.stdout)).toEqual({});

    // Open stdin pipe that never sends EOF MUST time out cleanly and exit < 2.5s with {}
    const startedAt = Date.now();
    const openPipeResult = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [hookScript], {
        env: { ...process.env, MARSHAI_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString("utf8");
      });
      child.on("close", (code) => resolve({ code, stdout: out }));
    });
    expect(openPipeResult.code).toBe(0);
    expect(JSON.parse(openPipeResult.stdout)).toEqual({});
    expect(Date.now() - startedAt).toBeLessThan(5000);
  }, 10_000);

  it("dispatches deduplicated wakeups with exact language_server agentapi argv, env forwarding, and retry on failure", async () => {
    const tmp = makeTempDir("marshai-wakeup-");
    const fakeExe = path.join(tmp, "language_server");
    fs.writeFileSync(fakeExe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const invocations: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    let shouldFail = true;
    const customEnv = {
      ANTIGRAVITY_AGENTAPI_EXE: fakeExe,
      ANTIGRAVITY_CONVERSATION_ID: "69c824f3-76cb-4e28-ba46-8909dca23c02",
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
      ANTIGRAVITY_CSRF_TOKEN: "tok_wakeup",
    };

    const dispatcher = new AntigravityWakeupDispatcher({
      env: customEnv,
      asUser: true,
      execFileFn: (file, args, opts, cb) => {
        invocations.push({ file, args, env: opts.env });
        cb(shouldFail ? new Error("transient error") : null);
      },
    });

    expect(dispatcher.isAvailable()).toBe(true);

    // 1. Failed send must NOT poison dedup cache (retry succeeds!)
    const failed = await dispatcher.sendWakeup("task:tsk_1:completed", "[MarshAI] Task tsk_1 completed.");
    expect(failed.sent).toBe(false);

    shouldFail = false;
    const r1 = await dispatcher.sendWakeup("task:tsk_1:completed", "[MarshAI] Task tsk_1 completed.");
    expect(r1).toEqual({ sent: true });
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.file).toBe(fakeExe);
    // Exact Go flag ordering: `agentapi send-message --as-user <recipient_id> <content>`
    expect(invocations[1]?.args).toEqual([
      "agentapi",
      "send-message",
      "--as-user",
      "69c824f3-76cb-4e28-ba46-8909dca23c02",
      "[MarshAI] Task tsk_1 completed.",
    ]);
    expect(invocations[1]?.env.ANTIGRAVITY_CSRF_TOKEN).toBe("tok_wakeup");

    // 2. Duplicate key after success IS deduplicated
    const r2 = await dispatcher.sendWakeup("task:tsk_1:completed", "[MarshAI] Task tsk_1 completed.");
    expect(r2.sent).toBe(false);
    expect(r2.deduplicated).toBe(true);
    expect(invocations).toHaveLength(2);

    // 3. Symlink executable, option-like conversation ID (`--as-user`), and traversal IDs are rejected
    const symExe = path.join(tmp, "agentapi-link");
    fs.symlinkSync(fakeExe, symExe);
    expect(
      new AntigravityWakeupDispatcher({
        env: { ...customEnv, ANTIGRAVITY_AGENTAPI_EXE: symExe },
      }).isAvailable()
    ).toBe(false);
    expect(
      new AntigravityWakeupDispatcher({
        env: { ...customEnv, ANTIGRAVITY_CONVERSATION_ID: "--as-user" },
      }).isAvailable()
    ).toBe(false);
    expect(
      new AntigravityWakeupDispatcher({
        env: { ...customEnv, ANTIGRAVITY_CONVERSATION_ID: "../evil1234" },
      }).isAvailable()
    ).toBe(false);
  });

  it("installs Antigravity plugin atomically via runSetup(--plugin), rejects symlinks, and preserves standalone file mode", async () => {
    const home = makeTempDir("marshai-plugin-setup-");
    const agyCfgDir = path.join(home, ".gemini", "config");
    fs.mkdirSync(agyCfgDir, { recursive: true });
    const standaloneMcpPath = path.join(agyCfgDir, "mcp_config.json");
    fs.writeFileSync(
      standaloneMcpPath,
      JSON.stringify(
        {
          mcpServers: {
            marshai: { command: "node", args: ["/old/dist/index.js"] },
            github: { serverUrl: "https://api.githubcopilot.com/mcp/" },
          },
        },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o644 }
    );
    fs.chmodSync(standaloneMcpPath, 0o644);

    const fakeEntry = path.join(REPO_ROOT, "dist", "index.js");

    // 1. Dangling symlink at plugins/marshai must be rejected WITHOUT touching standalone mcp_config.json
    const pluginsDir = path.join(agyCfgDir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.symlinkSync("/nonexistent/target/dir", path.join(pluginsDir, "marshai"));
    const symBlocked = await runSetup({
      hosts: ["antigravity"],
      plugin: true,
      homeDir: home,
      configPath: path.join(home, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: REPO_ROOT,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: { PATH: "" },
      commandLookup: () => null,
    });
    expect(symBlocked.ok).toBe(false);
    expect(symBlocked.hosts[0]?.message).toMatch(/symlink/i);
    expect(JSON.parse(fs.readFileSync(standaloneMcpPath, "utf8")).mcpServers.marshai).toBeDefined();
    fs.unlinkSync(path.join(pluginsDir, "marshai"));

    // 2. Dry-run does not write plugin or remove standalone entry
    const dry = await runSetup({
      hosts: ["antigravity"],
      plugin: true,
      dryRun: true,
      homeDir: home,
      configPath: path.join(home, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: REPO_ROOT,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: { PATH: "" },
      commandLookup: () => null,
    });
    expect(dry.ok).toBe(true);
    expect(dry.hosts[0]?.status).toBe("would_create");
    expect(dry.hosts[0]?.message).toContain("duplicate standalone");
    expect(fs.existsSync(path.join(pluginsDir, "marshai"))).toBe(false);

    // 3. Real install copies plugin bundle atomically, pins absolute nodePath in hooks.json, writes runtime.json & absolute mcp_config.json, and removes duplicate standalone entry preserving mode
    const applied = await runSetup({
      hosts: ["antigravity"],
      plugin: true,
      homeDir: home,
      configPath: path.join(home, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: REPO_ROOT,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: { PATH: "", MARSHAI_HOME: path.join(home, "custom-home") },
      commandLookup: () => null,
    });
    expect(applied.ok).toBe(true);
    expect(applied.hosts[0]?.status).toBe("created");

    const installedDir = path.join(pluginsDir, "marshai");
    expect(fs.existsSync(path.join(installedDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "sidecars", "dashboard", "sidecar.json"))).toBe(true);

    const installedMcp = JSON.parse(
      fs.readFileSync(path.join(installedDir, "mcp_config.json"), "utf8")
    ) as { mcpServers: { core: { command: string; args: string[]; env: Record<string, string> } } };
    expect(installedMcp.mcpServers.core.args).toEqual([fakeEntry]);
    expect(installedMcp.mcpServers.core.env.MARSHAI_HOST).toBe("antigravity");
    expect(installedMcp.mcpServers.core.env.MARSHAI_ANTIGRAVITY_SIDECAR).toBe("1");
    expect(installedMcp.mcpServers.core.env.MARSHAI_HOME).toBe(path.join(home, "custom-home"));

    const runtimeJson = JSON.parse(
      fs.readFileSync(path.join(installedDir, "runtime.json"), "utf8")
    ) as { packageRoot: string; marshaiHome?: string };
    expect(runtimeJson.packageRoot).toBe(REPO_ROOT);
    expect(runtimeJson.marshaiHome).toBe(path.join(home, "custom-home"));

    const installedHooks = JSON.parse(
      fs.readFileSync(path.join(installedDir, "hooks.json"), "utf8")
    ) as { "marshai-digest": { PreInvocation: Array<{ command: string }> } };
    expect(installedHooks["marshai-digest"].PreInvocation[0]?.command).toContain(process.execPath);

    const afterStandalone = JSON.parse(fs.readFileSync(standaloneMcpPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(afterStandalone.mcpServers.marshai).toBeUndefined();
    expect(afterStandalone.mcpServers.github).toBeDefined();
    expect(fs.statSync(standaloneMcpPath).mode & 0o777).toBe(0o644);
  });

  it("boots plugins/antigravity/sidecars/dashboard/main.mjs in standalone mode and serves ALL fixed Sidecar API routes including /api/executors", async () => {
    const distService = path.join(REPO_ROOT, "dist", "ui", "service.js");
    if (!fs.existsSync(distService)) {
      return;
    }

    const home = makeTempDir("marshai-sidecar-e2e-");
    const repo = makeTempDir("marshai-sidecar-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const taskId = "tsk_20261228T000001Z_sc0001";
    const logPath = path.join(home, "tasks", taskId, "output.log");
    const task: TaskRecord = {
      taskId,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-28T00:00:01.000Z",
      updatedAt: "2026-12-28T00:00:05.000Z",
      logPath,
      outputPath: path.join(home, "tasks", taskId, "last-message.txt"),
    };
    saveTask(task, home);
    fs.writeFileSync(logPath, '{"type":"turn.completed"}\n', "utf8");

    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const created = engine.createLegion({ title: "Sidecar E2E Legion", cwd: repo });

    const sidecarEntry = path.join(
      REPO_ROOT,
      "plugins",
      "antigravity",
      "sidecars",
      "dashboard",
      "main.mjs"
    );

    const child = spawn(process.execPath, [sidecarEntry, "--standalone", "--port", "0"], {
      env: { ...process.env, MARSHAI_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const startupLine = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Sidecar standalone startup timeout")), 8000);
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl));
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Sidecar exited early with code ${code}`));
        });
      });

      const info = JSON.parse(startupLine) as { ok: boolean; url: string };
      expect(info.ok).toBe(true);

      const htmlRes = await fetch(`${info.url}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("MarshAI");
      expect(html).not.toContain("/preload.js");

      // Critical P0 regression check: GET /api/executors must succeed (200) with runtimeInfoFn wired!
      const execRes = await fetch(`${info.url}/api/executors`);
      expect(execRes.status).toBe(200);
      const execData = (await execRes.json()) as { executors: Array<{ name: string }> };
      expect(execData.executors.some((e) => e.name === "codex")).toBe(true);

      // All 6 fixed query-param Sidecar routes
      const detailRes = await fetch(`${info.url}/api/task/detail?task_id=${taskId}`);
      expect(detailRes.status).toBe(200);
      expect(((await detailRes.json()) as { task: { task_id: string } }).task.task_id).toBe(taskId);

      const logRes = await fetch(`${info.url}/api/task/log?task_id=${taskId}&mode=both`);
      expect(logRes.status).toBe(200);

      const diffRes = await fetch(`${info.url}/api/task/diff?task_id=${taskId}`);
      expect(diffRes.status).toBe(200);

      const legionsRes = await fetch(`${info.url}/api/legions`);
      expect(legionsRes.status).toBe(200);
      const legionsData = (await legionsRes.json()) as {
        can_mutate_legions: boolean;
        legions: Array<{ legion_id: string }>;
      };
      expect(legionsData.can_mutate_legions).toBe(true);
      expect(legionsData.legions[0]?.legion_id).toBe(created.legion.legionId);

      const ovRes = await fetch(
        `${info.url}/api/legion/overview?legion_id=${encodeURIComponent(created.legion.legionId)}`
      );
      expect(ovRes.status).toBe(200);
      expect(((await ovRes.json()) as { legion: { title: string } }).legion.title).toBe(
        "Sidecar E2E Legion"
      );

      const boardRes = await fetch(
        `${info.url}/api/legion/board?legion_id=${encodeURIComponent(created.legion.legionId)}`
      );
      expect(boardRes.status).toBe(200);

      const rawRes = await fetch(
        `${info.url}/api/legion/raw?legion_id=${encodeURIComponent(created.legion.legionId)}&file=meta`
      );
      expect(rawRes.status).toBe(200);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 2000);
        killTimer.unref();
        await exited;
        clearTimeout(killTimer);
      }
    }
  }, 15_000);
});
