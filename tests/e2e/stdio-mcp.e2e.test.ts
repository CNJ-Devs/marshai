import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);
const DIST_ENTRY = path.join(REPO_ROOT, "dist", "index.js");
const FAKE_CODEX_SCRIPT = path.join(
  REPO_ROOT,
  "tests",
  "e2e",
  "fixtures",
  "fake-codex-cli.mjs"
);

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeBinDir(): string {
  const binDir = makeTempDir("marshai-e2e-bin-");
  const codexBin = path.join(binDir, "codex");
  fs.writeFileSync(
    codexBin,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX_SCRIPT}" "$@"\n`,
    "utf8"
  );
  fs.chmodSync(codexBin, 0o755);
  return binDir;
}

function buildIsolatedEnv(
  marshaiHome: string,
  codexHome: string,
  binDir: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const nodeDir = path.dirname(process.execPath);
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (typeof val === "string") {
      result[key] = val;
    }
  }
  return {
    ...result,
    PATH: `${binDir}:${nodeDir}:${basePath}`,
    MARSHAI_HOME: marshaiHome,
    CODEX_HOME: codexHome,
    ...extra,
  };
}

function writeCodexOnlyConfig(marshaiHome: string, profileEnv?: Record<string, string>): void {
  fs.mkdirSync(marshaiHome, { recursive: true });
  fs.writeFileSync(
    path.join(marshaiHome, "config.json"),
    JSON.stringify(
      {
        version: 1,
        defaultExecutor: "codex",
        defaultWaitMs: 30000,
        defaultTimeoutMs: 600000,
        executors: {
          codex: {
            adapter: "codex",
            enabled: true,
            command: "codex",
            env: profileEnv,
            sandbox: "workspace-write",
            useOutputSchema: true,
          },
          "codex-readonly": {
            adapter: "codex",
            enabled: true,
            command: "codex",
            sandbox: "read-only",
            useOutputSchema: true,
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );
}

async function connectStdioClient(
  entrypoint: string,
  env: Record<string, string>
): Promise<{ client: Client; pid: number; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "marshai-e2e-client", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    pid: transport.pid!,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

function parseToolJson<T>(res: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content[0]?.text;
  if (!text) {
    throw new Error(`Expected JSON text content in MCP tool result, got: ${JSON.stringify(res)}`);
  }
  return JSON.parse(text) as T;
}

// Each case has its own homes and processes. Only drain the shared directory list once all have closed.
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    const nmLink = path.join(dir, "node_modules");
    if (fs.existsSync(nmLink)) {
      try {
        if (fs.lstatSync(nmLink).isSymbolicLink()) {
          fs.unlinkSync(nmLink);
        }
      } catch {
        // Ignore cleanup errors on already-removed links.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe.concurrent("MarshAI built-artifact stdio MCP & CLI E2E", () => {
  it("runs the CLI from an offline npm pack tarball", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-e2e-pack-"));
    try {
      const npmCacheDir = path.join(tmpDir, "npm-cache");
      const packed = await execFileAsync(
        "npm",
        ["pack", "--pack-destination", tmpDir, "--cache", npmCacheDir],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, npm_config_cache: npmCacheDir, npm_config_offline: "true" },
        }
      );
      const tgzName =
        packed.stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .at(-1) ?? "";
      expect(tgzName.endsWith(".tgz")).toBe(true);
      const tgzPath = path.join(tmpDir, tgzName);
      const extractDir = path.join(tmpDir, "extracted");
      fs.mkdirSync(extractDir);
      await execFileAsync("tar", ["-xzf", tgzPath, "-C", extractDir]);

      const packageDir = path.join(extractDir, "package");
      const entrypoint = path.join(packageDir, "dist", "index.js");
      fs.accessSync(entrypoint, fs.constants.X_OK);
      for (const file of [
        "skills/marshai/SKILL.md", "strategies/edd/STRATEGY.md",
        "schemas/task-result.schema.json", "LICENSE", "README.md",
      ]) {
        expect(fs.statSync(path.join(packageDir, file)).isFile()).toBe(true);
      }
      fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(packageDir, "node_modules"), "dir");

      const homeDir = path.join(tmpDir, "home");
      fs.mkdirSync(homeDir);
      const env = { HOME: homeDir, MARSHAI_HOME: path.join(homeDir, ".config", "marshai"), PATH: "" };
      const runCli = (...args: string[]) =>
        execFileAsync(process.execPath, [entrypoint, ...args], { cwd: homeDir, env });
      const help = await runCli("--help");
      expect(help.stdout).toContain("marshai setup");
      const strategies = await runCli("strategy", "list");
      expect(JSON.parse(strategies.stdout).bundled).toContain("edd");
      const stats = await runCli("stats", "--json");
      expect(JSON.parse(stats.stdout).schema).toBe("marshai-stats/v1");
      const setup = await runCli("setup", "--dry-run", "--json", "--skip-mcp");
      expect(JSON.parse(setup.stdout)).toMatchObject({
        ok: true, skills: [{ status: "would_create" }],
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs the full MCP main path (list -> run -> status -> resume -> review) with schema enforcement and strategy metadata", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-home-");
    const codexHome = makeTempDir("marshai-e2e-codex-");
    const targetRepo = makeTempDir("marshai-e2e-repo-");
    await execFileAsync("git", ["init"], { cwd: targetRepo });
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const conn = await connectStdioClient(
      DIST_ENTRY,
      buildIsolatedEnv(marshaiHome, codexHome, binDir)
    );
    try {
      const listRes = await conn.client.callTool({
        name: "marshai_list",
        arguments: { check_health: true },
      });
      const listData = parseToolJson<{
        server: { stale: boolean; version: string };
        session: { role: string; depth: number };
        strategy: { name: string; definition_path: string | null; workspace_path: string | null };
        executors: Array<{ name: string; health?: { status: string } }>;
      }>(listRes);
      expect(listData.server.stale).toBe(false);
      expect(listData.session.role).toBe("commander");
      expect(listData.strategy.name).toBe("edd");
      expect(listData.executors[0]?.health?.status).toBe("ready");

      const runRes = await conn.client.callTool({
        name: "marshai_run",
        arguments: {
          cwd: targetRepo,
          prompt: "implement main path",
        },
      });
      expect(runRes.isError).not.toBe(true);
      const runData = parseToolJson<{
        task_id: string;
        status: string;
        session_id: string;
        result?: { summary: string; next_steps: string[] };
      }>(runRes);
      expect(runData.status).toBe("completed");
      expect(runData.result?.summary).toContain("role=executor");
      expect(runData.result?.summary).toContain("depth=1");
      expect(runData.result?.summary).toContain("schema=true");
      expect(runData.result?.next_steps).toContain("MARSHAI_ROLE=executor");
      expect(runData.result?.next_steps).toContain("MARSHAI_DEPTH=1");
      expect(runData.result?.next_steps).toContain(`MARSHAI_TASK_ID=${runData.task_id}`);

      const statusRes = await conn.client.callTool({
        name: "marshai_status",
        arguments: { task_id: runData.task_id },
      });
      const statusData = parseToolJson<{ status: string; log_tail?: string }>(statusRes);
      expect(statusData.status).toBe("completed");
      expect(statusData.log_tail).toBeUndefined();

      const resumeRes = await conn.client.callTool({
        name: "marshai_resume",
        arguments: {
          task_id: runData.task_id,
          prompt: "follow up change",
        },
      });
      const resumeData = parseToolJson<{
        status: string;
        session_id: string;
        parent_task_id: string;
        result?: { summary: string };
      }>(resumeRes);
      expect(resumeData.status).toBe("completed");
      expect(resumeData.parent_task_id).toBe(runData.task_id);
      expect(resumeData.session_id).toBe(runData.session_id);
      expect(resumeData.result?.summary).toContain("fake-codex(resume)");

      const reviewRes = await conn.client.callTool({
        name: "marshai_review",
        arguments: { cwd: targetRepo, uncommitted: true },
      });
      const reviewData = parseToolJson<{
        status: string;
        result?: { summary: string };
      }>(reviewRes);
      expect(reviewData.status).toBe("completed");
      expect(reviewData.result?.summary).toContain("fake-codex(review)");
    } finally {
      await conn.close();
    }
  });

  it("handles async wait via 'marshai wait' CLI and cancellation via marshai_cancel", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-wait-home-");
    const codexHome = makeTempDir("marshai-e2e-wait-codex-");
    const targetRepo = makeTempDir("marshai-e2e-wait-repo-");
    await execFileAsync("git", ["init"], { cwd: targetRepo });
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const env = buildIsolatedEnv(marshaiHome, codexHome, binDir);
    const conn = await connectStdioClient(DIST_ENTRY, env);
    try {
      const asyncRun = parseToolJson<{ task_id: string; status: string }>(
        await conn.client.callTool({
          name: "marshai_run",
          arguments: {
            cwd: targetRepo,
            prompt: "SLEEP_MS=250 async wait job",
            wait_ms: 0,
          },
        })
      );
      expect(asyncRun.status).toBe("running");

      const { stdout } = await execFileAsync(
        process.execPath,
        [DIST_ENTRY, "wait", asyncRun.task_id, "--timeout-ms", "10000"],
        { env }
      );
      const waitOutcome = JSON.parse(stdout) as {
        task_id: string;
        status: string;
        log_tail?: string;
        result?: { summary: string };
      };
      expect(waitOutcome.task_id).toBe(asyncRun.task_id);
      expect(waitOutcome.status).toBe("completed");
      expect(waitOutcome.result?.summary).toContain("fake-codex(run)");
      expect(waitOutcome.log_tail).toBeUndefined();

      const cancelRun = parseToolJson<{ task_id: string; status: string }>(
        await conn.client.callTool({
          name: "marshai_run",
          arguments: {
            cwd: targetRepo,
            prompt: "SLEEP_MS=5000 cancel job",
            wait_ms: 0,
          },
        })
      );
      expect(cancelRun.status).toBe("running");

      const cancelRes = parseToolJson<{
        signal_sent: boolean;
        task: { status: string };
      }>(
        await conn.client.callTool({
          name: "marshai_cancel",
          arguments: { task_id: cancelRun.task_id },
        })
      );
      expect(cancelRes.signal_sent).toBe(true);
      expect(cancelRes.task.status).toBe("cancelled");
    } finally {
      await conn.close();
    }
  });

  it("blocks nested delegation inside real MARSHAI_ROLE=executor MCP server processes", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-exec-home-");
    const codexHome = makeTempDir("marshai-e2e-exec-codex-");
    const targetRepo = makeTempDir("marshai-e2e-exec-repo-");
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const conn = await connectStdioClient(
      DIST_ENTRY,
      buildIsolatedEnv(marshaiHome, codexHome, binDir, {
        MARSHAI_ROLE: "executor",
        MARSHAI_DEPTH: "1",
        MARSHAI_TASK_ID: "tsk_parent_e2e",
      })
    );
    try {
      const listData = parseToolJson<{
        session: { role: string; depth: number; max_depth: number; task_id: string | null };
      }>(await conn.client.callTool({ name: "marshai_list", arguments: {} }));
      expect(listData.session).toEqual({
        role: "executor",
        depth: 1,
        max_depth: 1,
        task_id: "tsk_parent_e2e",
      });

      const runRes = await conn.client.callTool({
        name: "marshai_run",
        arguments: { cwd: targetRepo, prompt: "Should be rejected" },
      });
      expect(runRes.isError).toBe(true);
      const errData = parseToolJson<{ error: string }>(runRes);
      expect(errData.error).toMatch(/Nested MarshAI delegation is blocked/);

      // Nested legion spawn must also be blocked inside executor depth=1
      const legionAddRes = await conn.client.callTool({
        name: "marshai_mission",
        arguments: {
          action: "create",
          title: "Nested Legion",
          cwd: targetRepo,
        },
      });
      expect(legionAddRes.isError).toBe(true);
      expect(parseToolJson<{ error: string }>(legionAddRes).error).toMatch(
        /Nested MarshAI delegation is blocked/
      );
    } finally {
      await conn.close();
    }
  });

  it("allows depth=1 legion workers to collaborate via marshai_board and wakes 'marshai legion wait' CLI", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-lgn-home-");
    const codexHome = makeTempDir("marshai-e2e-lgn-codex-");
    const targetRepo = makeTempDir("marshai-e2e-lgn-repo-");
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const commanderEnv = buildIsolatedEnv(marshaiHome, codexHome, binDir);
    const commander = await connectStdioClient(DIST_ENTRY, commanderEnv);
    let legionId = "";
    try {
      const created = parseToolJson<{ legion: { legionId: string } }>(
        await commander.client.callTool({
          name: "marshai_mission",
          arguments: {
            action: "create",
            title: "E2E Collaboration Legion",
            cwd: targetRepo,
          },
        })
      );
      legionId = created.legion.legionId;
    } finally {
      await commander.close();
    }

    // Start zero-token CLI wait in background before worker posts
    const waitCliPromise = execFileAsync(
      process.execPath,
      [DIST_ENTRY, "legion", "wait", legionId, "--since", "0", "--mentions-only", "--timeout-ms", "10000"],
      { env: commanderEnv }
    );

    // Connect a depth=1 worker session with MARSHAI_LEGION_ID & MARSHAI_MEMBER_NAME
    const workerEnv = buildIsolatedEnv(marshaiHome, codexHome, binDir, {
      MARSHAI_ROLE: "executor",
      MARSHAI_DEPTH: "1",
      MARSHAI_TASK_ID: "tsk_worker_e2e",
      MARSHAI_LEGION_ID: legionId,
      MARSHAI_MEMBER_NAME: "verifier",
    });
    const worker = await connectStdioClient(DIST_ENTRY, workerEnv);
    try {
      // Worker can post to marshai_board without passing legion_id or author explicitly
      const postRes = await worker.client.callTool({
        name: "marshai_board",
        arguments: {
          action: "post",
          text: "@coordinator Contract check complete [checkpoint]",
          wake: false,
        },
      });
      expect(postRes.isError).not.toBe(true);
      const posted = parseToolJson<{ message: { author: string; text: string } }>(postRes);
      expect(posted.message.author).toBe("verifier");

      const readRes = await worker.client.callTool({
        name: "marshai_board",
        arguments: { action: "read" },
      });
      expect(readRes.isError).not.toBe(true);
      expect(parseToolJson<{ messages: unknown[] }>(readRes).messages).toHaveLength(1);

      const heartbeats: Array<{ progress: number; message?: string }> = [];
      const waitRes = await worker.client.callTool(
        { name: "marshai_board", arguments: { action: "wait", since_seq: 1, timeout_ms: 100 } },
        undefined,
        { onprogress: (event) => heartbeats.push(event) }
      );
      expect(waitRes.isError).not.toBe(true);
      expect(heartbeats[0]).toMatchObject({ progress: 1, message: expect.stringContaining(legionId) });

      // Worker cannot spoof author or mutate legion plan
      const spoofRes = await worker.client.callTool({
        name: "marshai_board",
        arguments: { action: "post", author: "coordinator", text: "spoof attempt" },
      });
      expect(spoofRes.isError).toBe(true);
      const planMutRes = await worker.client.callTool({
        name: "marshai_mission",
        arguments: { action: "plan", legion_id: legionId, goal: "hijack" },
      });
      expect(planMutRes.isError).toBe(true);
    } finally {
      await worker.close();
    }

    // A standalone non-legion executor (no MARSHAI_LEGION_ID) must be blocked from marshai_board
    const standaloneExec = await connectStdioClient(
      DIST_ENTRY,
      buildIsolatedEnv(marshaiHome, codexHome, binDir, {
        MARSHAI_ROLE: "executor",
        MARSHAI_DEPTH: "1",
        MARSHAI_TASK_ID: "tsk_standalone_e2e",
      })
    );
    try {
      const roguePost = await standaloneExec.client.callTool({
        name: "marshai_board",
        arguments: {
          action: "post",
          legion_id: legionId,
          author: "coordinator",
          text: "rogue post",
        },
      });
      expect(roguePost.isError).toBe(true);
    } finally {
      await standaloneExec.close();
    }

    const { stdout } = await waitCliPromise;
    const cliResult = JSON.parse(stdout) as {
      timed_out: boolean;
      legion_id: string;
      messages: Array<{ author: string; text: string }>;
    };
    expect(cliResult.timed_out).toBe(false);
    expect(cliResult.legion_id).toBe(legionId);
    expect(cliResult.messages[0]?.author).toBe("verifier");
    expect(cliResult.messages[0]?.text).toContain("@coordinator");
  });

  it("runs and resumes in the same verified MarshAI worktree", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-wt-home-");
    const codexHome = makeTempDir("marshai-e2e-wt-codex-");
    const targetRepo = makeTempDir("marshai-e2e-wt-repo-");
    await execFileAsync("git", ["init"], { cwd: targetRepo });
    fs.writeFileSync(path.join(targetRepo, "README.md"), "# temp\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: targetRepo });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
      { cwd: targetRepo }
    );
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const conn = await connectStdioClient(
      DIST_ENTRY,
      buildIsolatedEnv(marshaiHome, codexHome, binDir)
    );
    try {
      const runData = parseToolJson<{
        status: string;
        task_id: string;
        result: { next_steps: string[] };
        worktree: boolean;
        worktree_path: string | null;
        worktree_path_verified?: boolean;
      }>(
        await conn.client.callTool({
          name: "marshai_run",
          arguments: {
            cwd: targetRepo,
            prompt: "Run in isolated worktree",
            worktree: true,
          },
        })
      );
      expect(runData.status).toBe("completed");
      expect(runData.worktree).toBe(true);
      expect(runData.worktree_path_verified).toBe(true);
      const expected = fs.realpathSync(path.join(marshaiHome, "worktrees", runData.task_id));
      expect(runData.worktree_path).toBe(expected);
      expect(runData.result.next_steps).toContain(`cwd=${expected}`);
      const resumed = parseToolJson<typeof runData>(await conn.client.callTool({
        name: "marshai_resume",
        arguments: { task_id: runData.task_id, prompt: "Continue in the same worktree" },
      }));
      expect(resumed.status).toBe("completed");
      expect(resumed.worktree_path_verified).toBe(true);
      expect(resumed.worktree_path).toBe(expected);
      expect(resumed.result.next_steps).toContain(`cwd=${expected}`);
    } finally {
      await conn.close();
    }
  });

  it("enforces a worktree lease across independent stdio servers and sessions until cancellation", async () => {
    const home = makeTempDir();
    const repo = makeTempDir();
    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init",
    ], { cwd: repo });
    writeCodexOnlyConfig(home);
    const env = buildIsolatedEnv(home, makeTempDir(), createFakeBinDir());
    const first = await connectStdioClient(DIST_ENTRY, env);
    const second = await connectStdioClient(DIST_ENTRY, env);
    try {
      const parent = parseToolJson<{ task_id: string; worktree_path: string }>(
        await first.client.callTool({
          name: "marshai_run", arguments: { cwd: repo, worktree: true, prompt: "Start" },
        })
      );
      const active = parseToolJson<{ task_id: string; status: string }>(
        await first.client.callTool({
          name: "marshai_resume",
          arguments: { task_id: parent.task_id, prompt: "SLEEP_MS=15000", wait_ms: 0 },
        })
      );
      expect(active.status).toBe("running");
      const other = { cwd: parent.worktree_path, session_id: "different-session", prompt: "Continue" };
      const denied = await second.client.callTool({ name: "marshai_resume", arguments: other });
      expect(denied.isError).toBe(true);
      expect(parseToolJson(denied)).toEqual({ error: expect.stringMatching(/worktree lease.*agent/i) });
      expect(fs.readdirSync(path.join(home, "tasks")).sort()).toEqual([parent.task_id, active.task_id].sort());

      const cancelled = await first.client.callTool({
        name: "marshai_cancel", arguments: { task_id: active.task_id },
      });
      expect(parseToolJson(cancelled)).toMatchObject({ task: { status: "cancelled" } });
      const resumed = await second.client.callTool({ name: "marshai_resume", arguments: other });
      expect(parseToolJson(resumed)).toMatchObject({ status: "completed", session_id: other.session_id });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("reviews refs from the profile Git environment using the configured Codex review model", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-review-home-");
    const codexHome = makeTempDir("marshai-e2e-review-codex-");
    const repo = makeTempDir("marshai-e2e-review-repo-");
    const cwd = makeTempDir("marshai-e2e-review-cwd-");
    await execFileAsync("git", ["init"], { cwd });
    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "-m", "init",
    ], { cwd: repo });
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'review_model = "review-default"\n');
    writeCodexOnlyConfig(marshaiHome, { GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: cwd });

    const env = buildIsolatedEnv(marshaiHome, codexHome, createFakeBinDir());
    const conn = await connectStdioClient(DIST_ENTRY, env);
    try {
      const review = await conn.client.callTool({
        name: "marshai_review", arguments: { cwd, commit: "HEAD" },
      });
      expect(parseToolJson<{ result: { next_steps: string[] } }>(review).result.next_steps)
        .toContain("model=review-default");
      for (const ref of ["base", "commit"]) {
        const invalid = await conn.client.callTool({
          name: "marshai_review", arguments: { cwd, [ref]: "absent" },
        });
        expect(invalid.isError).toBe(true);
        expect(parseToolJson<{ error: string }>(invalid).error)
          .toBe(`Failed to resolve Git ${ref} ref "absent" in "${cwd}".`);
      }
    } finally {
      await conn.close();
    }
  });

  it("survives installation move/deletion while MCP server process is running (#12 regression)", async () => {
    const tmpInstall = makeTempDir("marshai-e2e-moved-install-");
    fs.cpSync(path.join(REPO_ROOT, "dist"), path.join(tmpInstall, "dist"), {
      recursive: true,
    });
    const strategiesSrc = path.join(REPO_ROOT, "strategies");
    if (fs.existsSync(strategiesSrc)) {
      fs.cpSync(strategiesSrc, path.join(tmpInstall, "strategies"), {
        recursive: true,
      });
    }
    fs.copyFileSync(
      path.join(REPO_ROOT, "package.json"),
      path.join(tmpInstall, "package.json")
    );
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules"),
      path.join(tmpInstall, "node_modules")
    );

    const marshaiHome = makeTempDir("marshai-e2e-moved-home-");
    const codexHome = makeTempDir("marshai-e2e-moved-codex-");
    const targetRepo = makeTempDir("marshai-e2e-moved-repo-");
    await execFileAsync("git", ["init"], { cwd: targetRepo });
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const movedEntry = path.join(tmpInstall, "dist", "index.js");
    const conn = await connectStdioClient(
      movedEntry,
      buildIsolatedEnv(marshaiHome, codexHome, binDir)
    );
    try {
      fs.unlinkSync(path.join(tmpInstall, "node_modules"));
      fs.rmSync(tmpInstall, { recursive: true, force: true });

      const listData = parseToolJson<{
        server: { stale: boolean; reason?: string; warning?: string };
      }>(await conn.client.callTool({ name: "marshai_list", arguments: {} }));
      expect(listData.server.stale).toBe(true);
      expect(listData.server.reason).toBe("entrypoint_missing");
      expect(listData.server.warning).toContain("no longer exists on disk");

      const runRes = await conn.client.callTool({
        name: "marshai_run",
        arguments: {
          cwd: targetRepo,
          prompt: "Still enforce output schema after install moved",
        },
      });
      expect(runRes.isError).not.toBe(true);
      const runData = parseToolJson<{
        status: string;
        server_warning?: string;
        result?: { summary: string };
      }>(runRes);
      expect(runData.status).toBe("completed");
      expect(runData.result?.summary).toContain("schema=true");
      expect(runData.server_warning).toContain("no longer exists on disk");
    } finally {
      await conn.close();
    }
  });

  it("runs classic CLI init and doctor against fresh and legacy v0.1 configs", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-cli-home-");
    const codexHome = makeTempDir("marshai-e2e-cli-codex-");
    const binDir = createFakeBinDir();
    // Doctor probes every default profile. Keep real, potentially authenticated CLIs out of this fixture.
    const env = buildIsolatedEnv(marshaiHome, codexHome, binDir, { PATH: binDir });

    const initOut = await execFileAsync(process.execPath, [DIST_ENTRY, "init"], { env });
    expect(initOut.stdout).toContain("Created MarshAI config at:");

    const doctorOut = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "doctor"],
      { env }
    );
    expect(doctorOut.stdout).toContain("codex: adapter=codex [supported], enabled");
    expect(doctorOut.stdout).toContain("health=ready (codex-cli 0.99.0-fake");

    const legacyHome = makeTempDir("marshai-e2e-legacy-cli-");
    fs.writeFileSync(
      path.join(legacyHome, "config.json"),
      JSON.stringify({
        version: 1,
        defaultExecutor: "codex",
        defaultWaitMs: 30000,
        defaultTimeoutMs: 600000,
        executors: {
          codex: {
            adapter: "codex",
            enabled: true,
            command: "codex",
            sandbox: "workspace-write",
          },
        },
      }),
      "utf8"
    );
    const legacyDoctor = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "doctor"],
      { env: { ...env, MARSHAI_HOME: legacyHome } }
    );
    expect(legacyDoctor.stdout).toContain("Default executor: codex");
    expect(legacyDoctor.stdout).toContain("health=ready");
  });

  it("runs built dist/index.js setup and strategy CLI commands end-to-end", async () => {
    const cliHome = makeTempDir("marshai-e2e-cli-ss-home-root-");
    const marshaiHome = path.join(cliHome, ".config", "marshai");
    const emptyBin = path.join(cliHome, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    const env: Record<string, string> = {
      ...process.env,
      HOME: cliHome,
      XDG_CONFIG_HOME: path.join(cliHome, ".config"),
      MARSHAI_HOME: marshaiHome,
      CODEX_HOME: path.join(cliHome, ".codex"),
      CLAUDE_CONFIG_DIR: path.join(cliHome, ".claude"),
      PATH: emptyBin,
    };

    const [verExplicit, verExtensionless, verDir, verV8Flag] = await Promise.all([
      execFileAsync(process.execPath, [DIST_ENTRY, "--version"], { env }),
      execFileAsync(process.execPath, [path.join(REPO_ROOT, "dist", "index"), "--version"], { env }),
      execFileAsync(process.execPath, [path.join(REPO_ROOT, "dist"), "--version"], { env }),
      execFileAsync(process.execPath, ["-max-old-space-size=512", DIST_ENTRY, "--version"], { env }),
    ]);
    expect(verExplicit.stdout.trim().length).toBeGreaterThan(0);
    expect(verExtensionless.stdout).toBe(verExplicit.stdout);
    expect(verDir.stdout).toBe(verExplicit.stdout);

    expect(verV8Flag.stdout).toBe(verExplicit.stdout);

    const importedViaEval = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const m = await import(process.argv[1]); console.log(typeof m[process.argv[2]]);",
        "./dist/index.js",
        "cmdSetup",
      ],
      { env, cwd: REPO_ROOT }
    );
    expect(importedViaEval.stdout).toBe("function\n");
    expect(importedViaEval.stderr).toBe("");

    const helpRes = await execFileAsync(process.execPath, [DIST_ENTRY, "setup", "--help"], {
      env,
    });
    expect(helpRes.stdout).toContain("marshai setup [options]");
    expect(helpRes.stdout).toContain("--dry-run");

    const dryJsonRes = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "setup", "--dry-run", "--json", "--skip-doctor"],
      { env }
    );
    const parsedSetup = JSON.parse(dryJsonRes.stdout) as {
      ok: boolean;
      dryRun: boolean;
      config: { strategy?: string };
    };
    expect(parsedSetup.ok).toBe(true);
    expect(parsedSetup.dryRun).toBe(true);
    expect(parsedSetup.config.strategy).toBe("edd");

    const badSetup = spawnSync(
      process.execPath,
      [DIST_ENTRY, "setup", "--strategy", "--dry-run"],
      { env, encoding: "utf8" }
    );
    expect(badSetup.status).toBe(1);
    expect(fs.existsSync(path.join(marshaiHome, "config.json"))).toBe(false);

    const showDefault = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "show"],
      { env }
    );
    expect(JSON.parse(showDefault.stdout)).toMatchObject({
      name: "edd",
      installed: false,
    });

    await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "use", "rapid"],
      { env }
    );
    const listRes = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "list"],
      { env }
    );
    expect(JSON.parse(listRes.stdout)).toMatchObject({ active: "rapid" });

    const blockedWs = path.join(marshaiHome, "workspaces", "blocked");
    fs.writeFileSync(blockedWs, "not-a-dir", "utf8");
    const blockedUse = spawnSync(
      process.execPath,
      [DIST_ENTRY, "strategy", "use", "blocked"],
      { env, encoding: "utf8" }
    );
    expect(blockedUse.status).toBe(1);
    const showAfterBlocked = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "show"],
      { env }
    );
    expect(JSON.parse(showAfterBlocked.stdout)).toMatchObject({ name: "rapid" });

    await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "use", "none"],
      { env }
    );
    const showNone = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "strategy", "show"],
      { env }
    );
    expect(JSON.parse(showNone.stdout)).toEqual({
      name: "none",
      definition_path: null,
      workspace_path: null,
      installed: false,
    });

    const invalidUse = spawnSync(
      process.execPath,
      [DIST_ENTRY, "strategy", "use", "../bad"],
      { env, encoding: "utf8" }
    );
    expect(invalidUse.status).toBe(1);

    const wtHelp = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "worktree", "--help"],
      { env }
    );
    expect(wtHelp.stdout).toContain("marshai worktree [list]");
    expect(wtHelp.stdout).toContain("--older-than");

    const wtRepo = makeTempDir("marshai-e2e-wt-repo-");
    const wtEnv = { ...env, PATH: process.env.PATH ?? "" };
    await execFileAsync("git", ["init"], { cwd: wtRepo, env: wtEnv });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"],
      { cwd: wtRepo, env: wtEnv }
    );
    const managedWt = path.join(marshaiHome, "worktrees", "tsk_e2e_clean");
    await execFileAsync("git", ["worktree", "add", "--detach", managedWt, "HEAD"], {
      cwd: wtRepo,
      env: wtEnv,
    });
    const listWt = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "worktree", "list", "--json"],
      { env: wtEnv }
    );
    expect(JSON.parse(listWt.stdout).worktrees[0]).toMatchObject({
      task_id: "tsk_e2e_clean",
      kind: "worktree",
      safe_to_clean: true,
    });
    const dryCleanWt = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "worktree", "clean", "--all", "--dry-run", "--json"],
      { env: wtEnv }
    );
    expect(JSON.parse(dryCleanWt.stdout)).toMatchObject({
      ok: true,
      dry_run: true,
      would_remove_count: 1,
    });
    const cleanWt = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "worktree", "clean", "tsk_e2e_clean", "--json"],
      { env: wtEnv }
    );
    expect(JSON.parse(cleanWt.stdout)).toMatchObject({
      ok: true,
      removed_count: 1,
    });
    expect(fs.existsSync(managedWt)).toBe(false);

    const statsHelp = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "stats", "--help"],
      { env }
    );
    expect(statsHelp.stdout).toContain("marshai stats [options]");

    const statTaskDir = path.join(marshaiHome, "tasks", "tsk_e2e_stat");
    fs.mkdirSync(statTaskDir, { recursive: true });
    const statNow = new Date().toISOString();
    fs.writeFileSync(
      path.join(statTaskDir, "meta.json"),
      JSON.stringify({
        taskId: "tsk_e2e_stat",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: wtRepo,
        status: "completed",
        createdAt: statNow,
        updatedAt: statNow,
        completedAt: statNow,
        durationMs: 420,
        tokensUsed: 88,
        logPath: path.join(statTaskDir, "output.log"),
        outputPath: path.join(statTaskDir, "last-message.txt"),
      }),
      "utf8"
    );
    const statsJson = await execFileAsync(
      process.execPath,
      [DIST_ENTRY, "stats", "--json"],
      { env }
    );
    expect(JSON.parse(statsJson.stdout)).toMatchObject({
      schema: "marshai-stats/v1",
      ok: true,
      summary: {
        total_tasks: 1,
        terminal_tasks: 1,
        success_rate: 1,
        duration_ms: { avg_ms: 420 },
        tokens: { reported_tasks: 1, total: 88 },
      },
    });
  });

  it("publishes Codex global and thread entrypoints with a private app backend over stdio", async () => {
    const home = makeTempDir();
    writeCodexOnlyConfig(home);
    const env = buildIsolatedEnv(home, makeTempDir(), createFakeBinDir(), { MARSHAI_HOST: "codex" });
    const conn = await connectStdioClient(DIST_ENTRY, env);
    try {
      const { tools } = await conn.client.listTools();
      const dashboard = tools.find((tool) => tool.name === "marshai_dashboard")!;
      const uri = "ui://marshai/dashboard.html";
      expect(dashboard._meta).toMatchObject({
        ui: { resourceUri: uri },
        "openai/ui": {
          entrypoints: [{ type: "global", greeting: expect.stringContaining("MarshAI") }, { type: "thread" }],
        },
        "openai/outputTemplate": uri,
        "openai/widgetAccessible": true,
      });
      expect(dashboard._meta?.["com.google.antigravity/ui"]).toBeUndefined();
      const appTools = tools.filter((tool) => tool.name.startsWith("marshai_app_"));
      expect(appTools.length).toBeGreaterThan(0);
      for (const tool of appTools) {
        expect(tool._meta).toEqual({
          ui: { visibility: ["app"] }, "openai/widgetAccessible": true, "openai/visibility": "private",
        });
      }
      const { contents } = await conn.client.readResource({ uri });
      expect(contents[0]).toMatchObject({
        uri, mimeType: "text/html;profile=mcp-app",
        _meta: { ui: { prefersBorder: false }, "openai/widgetCSP": { resource_domains: [], connect_domains: [] } },
      });
    } finally {
      await conn.close();
    }
  });

  it("serves MCP App dashboard resource, entrypoint tool, and app-only tools over built stdio server", async () => {
    const marshaiHome = makeTempDir("marshai-e2e-ui-home-");
    const codexHome = makeTempDir("marshai-e2e-ui-codex-");
    const repo = makeTempDir("marshai-e2e-ui-repo-");
    await execFileAsync("git", ["init"], { cwd: repo });
    const binDir = createFakeBinDir();
    writeCodexOnlyConfig(marshaiHome);

    const env = buildIsolatedEnv(marshaiHome, codexHome, binDir, { MARSHAI_HOST: "", CODEX_THREAD_ID: "inherited" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY, "serve"],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "marshai-e2e-ui", version: "1.0.0" });
    await client.connect(transport);
    try {
      const resources = await client.listResources();
      const uiRes = resources.resources.find((r) => r.uri === "ui://marshai/dashboard.html");
      expect(uiRes?.mimeType).toBe("text/html;profile=mcp-app");

      const htmlRes = await client.readResource({ uri: "ui://marshai/dashboard.html" });
      expect(htmlRes.contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
      const htmlText = (htmlRes.contents[0] as { text: string }).text;
      expect(htmlText).toContain("<!doctype html>");
      expect(htmlText.length).toBeGreaterThan(5000);
      expect(htmlText.length).toBeLessThan(10 * 1024 * 1024);

      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name);
      expect(toolNames).toContain("marshai_mission");
      expect(toolNames).not.toContain("marshai_legion");
      const dashTool = tools.tools.find((t) => t.name === "marshai_dashboard");
      expect(dashTool?._meta).toMatchObject({
        ui: { resourceUri: "ui://marshai/dashboard.html" },
        "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane" }, { type: "global" }] },
      });
      expect(dashTool?._meta?.["openai/ui"]).toBeUndefined();
      const appTasksTool = tools.tools.find((t) => t.name === "marshai_app_tasks");
      expect(appTasksTool?._meta).toMatchObject({ ui: { visibility: ["app"] } });

      const runRes = await client.callTool({
        name: "marshai_run",
        arguments: { cwd: repo, prompt: "# E2E UI task\nVerify dashboard.", wait_ms: 5000 },
      });
      const runData = JSON.parse((runRes.content as { text: string }[])[0].text) as {
        task_id: string;
        raw_last_message?: string;
        log_tail?: string;
      };
      // Context Firewall preserved on existing marshai_run
      expect(runData.raw_last_message).toBeUndefined();
      expect(runData.log_tail).toBeUndefined();

      const dashRes = await client.callTool({ name: "marshai_dashboard", arguments: {} });
      expect((dashRes.content as { text: string }[])[0].text.length).toBeLessThan(120);

      const detailRes = await client.callTool({
        name: "marshai_app_task_detail",
        arguments: { task_id: runData.task_id },
      });
      const detail = detailRes.structuredContent as {
        prompt?: string;
        task: { task_id: string; title: string };
      };
      expect(detail.task.task_id).toBe(runData.task_id);
      expect(detail.prompt).toContain("Verify dashboard.");
    } finally {
      await client.close();
    }
  });
});

describe.concurrent("detached supervision", () => {
  function setup() {
    const home = makeTempDir();
    const cwd = makeTempDir();
    writeCodexOnlyConfig(home);
    const env = buildIsolatedEnv(home, makeTempDir(), createFakeBinDir());
    const dir = (id: string) => path.join(home, "tasks", id);
    const meta = (id: string) => JSON.parse(fs.readFileSync(path.join(dir(id), "meta.json"), "utf8"));
    const release = (id: string) => fs.writeFileSync(path.join(dir(id), "release"), "");
    const wait = async (id: string) => JSON.parse((await execFileAsync(
      process.execPath, [DIST_ENTRY, "wait", id], { env, timeout: 6000 }
    )).stdout);
    return { home, cwd, env, dir, meta, release, wait };
  }

  async function stop(conn: Awaited<ReturnType<typeof connectStdioClient>>, signal: NodeJS.Signals) {
    process.kill(conn.pid, signal);
    await vi.waitFor(() => expect(() => process.kill(conn.pid, 0)).toThrow(/ESRCH/), { timeout: 4000 });
    await conn.close();
  }

  it("finishes a leased legion task after SIGTERM and replacement of dist", async () => {
    const { home, cwd, env, dir, meta, release, wait } = setup();
    await execFileAsync("git", ["init"], { cwd });
    await execFileAsync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init",
    ], { cwd });
    const install = makeTempDir();
    const dist = path.join(install, "dist");
    const entry = path.join(dist, "index.js");
    fs.cpSync(path.dirname(DIST_ENTRY), dist, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(install, "package.json"));
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(install, "node_modules"));
    const first = await connectStdioClient(entry, env);
    let id = "";
    let legionId = "";
    try {
      const created = parseToolJson<{ legion: { legionId: string } }>(await first.client.callTool({
        name: "marshai_mission", arguments: { action: "create", cwd, title: "Restart" },
      }));
      legionId = created.legion.legionId;
      const added = parseToolJson<{ tasks: { taskId: string }[] }>(await first.client.callTool({
        name: "marshai_mission",
        arguments: { action: "add", legion_id: legionId, name: "worker", brief: "WAIT_FOR_RELEASE", workspace: "branch", wait_ms: 0 },
      }));
      id = added.tasks[0].taskId;
      await vi.waitFor(() => expect(meta(id).sessionId).toBeTruthy(), { timeout: 4000 });
      expect(meta(id)).toMatchObject({ detached: true, status: "running", ownerPid: expect.any(Number), pid: expect.any(Number) });
      expect(meta(id).ownerPid).not.toBe(first.pid);
      await stop(first, "SIGTERM");
      fs.rmSync(dist, { recursive: true });
      fs.cpSync(path.dirname(DIST_ENTRY), dist, { recursive: true });
      fs.appendFileSync(path.join(dist, "detached-worker.js"),
        '\nimport fs from "node:fs"; fs.writeFileSync(new URL("./new-build", import.meta.url), "");\n');
      const fresh = await connectStdioClient(entry, env);
      try {
        const status = () => fresh.client.callTool({ name: "marshai_status", arguments: { task_id: id } });
        expect(parseToolJson(await status())).toMatchObject({ status: "running", is_active: true, process_alive: true });
        const conflict = await fresh.client.callTool({
          name: "marshai_run", arguments: { cwd: meta(id).worktreePath, prompt: "competing edit" },
        });
        expect(parseToolJson(conflict)).toMatchObject({ error: expect.stringMatching(/lease.*agent/i) });
        expect(fs.existsSync(path.join(dist, "new-build"))).toBe(true);
        release(id);
        const outcome = await wait(id);
        expect(outcome).toMatchObject({ status: "completed", worktree_path_verified: true,
          git_snapshot: { head_commit: expect.stringMatching(/^[a-f0-9]{40}$/) } });
        expect(outcome.log_tail).toBeUndefined();
        expect(outcome.raw_last_message).toBeUndefined();
        expect(meta(id)).toMatchObject({ status: "completed", gitSnapshot: outcome.git_snapshot, exitCode: 0 });
        expect(fs.readFileSync(path.join(dir(id), "output.log"), "utf8")).toMatch(/thread.started[\s\S]*turn.completed/);
        expect(parseToolJson(await status())).toMatchObject({ status: "completed", is_active: false });
        const legionDir = path.join(home, "legions", legionId);
        await vi.waitFor(() => {
          const board = fs.readFileSync(path.join(legionDir, "board.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
          expect(board.filter(m => m.taskId === id)).toEqual([
            expect.objectContaining({ kind: "completion", author: "worker", tags: ["done"] }),
          ]);
        }, { timeout: 4000 });
        expect(JSON.parse(fs.readFileSync(path.join(legionDir, "members.json"), "utf8"))).toContainEqual(
          expect.objectContaining({ name: "worker", status: "waiting", lastTaskId: id, taskIds: [id] })
        );
        expect(fs.readdirSync(path.join(home, "leases"))).toHaveLength(0);
      } finally {
        await fresh.close();
      }
    } finally {
      if (id) release(id);
      await first.close();
    }
  });

  it("cancels the executor group from a new server after stdin closes without affecting a sibling", async () => {
    const { cwd, env, dir, release, meta, wait } = setup();
    await execFileAsync("git", ["init"], { cwd });
    const original = await connectStdioClient(DIST_ENTRY, env);
    const run = async (prompt: string) => parseToolJson<{ task_id: string }>(await original.client.callTool({
      name: "marshai_run", arguments: { cwd, prompt, wait_ms: 0 },
    })).task_id;
    const [id, sibling] = await Promise.all([run("WAIT_FOR_RELEASE WITH_DESCENDANT"), run("WAIT_FOR_RELEASE")]);
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir(id), "descendant-ready"))).toBe(true), { timeout: 4000 });
      await original.close();
      expect(meta(id).status).toBe("running");
      const fresh = await connectStdioClient(DIST_ENTRY, env);
      try {
        const cancelled = parseToolJson(await fresh.client.callTool({
          name: "marshai_cancel", arguments: { task_id: id },
        }));
        expect(cancelled).toMatchObject({ signal_sent: true, task: { status: "cancelled" } });
        expect(fs.existsSync(path.join(dir(id), "descendant-stopped"))).toBe(true);
        expect(meta(id).status).toBe("cancelled");
        expect(meta(id).recoverable).toBeUndefined();
        expect(meta(sibling).status).toBe("running");
        release(sibling);
        expect((await wait(sibling)).status).toBe("completed");
      } finally {
        await fresh.close();
      }
    } finally {
      release(sibling);
      await original.close();
    }
  });

  it("reconciles a hard-killed session promptly and resumes only on request", async () => {
    const { cwd, env, meta, wait } = setup();
    await execFileAsync("git", ["init"], { cwd });
    const original = await connectStdioClient(DIST_ENTRY, env);
    const { task_id: id } = parseToolJson<{ task_id: string }>(await original.client.callTool({
      name: "marshai_run", arguments: { cwd, prompt: "WAIT_FOR_RELEASE", wait_ms: 0 },
    }));
    try {
      await vi.waitFor(() => expect(meta(id).sessionId).toBeTruthy(), { timeout: 4000 });
      const { pid, ownerPid, sessionId } = meta(id);
      await stop(original, "SIGINT");
      process.kill(ownerPid, "SIGKILL");
      process.kill(pid, "SIGKILL");
      const expected = { status: "failed", recoverable: true, session_id: sessionId, hint: expect.stringContaining("marshai_resume") };
      expect(await wait(id)).toMatchObject(expected);
      expect(meta(id)).toMatchObject({ status: "failed", recoverable: true });
      const fresh = await connectStdioClient(DIST_ENTRY, env);
      try {
        expect(parseToolJson(await fresh.client.callTool({
          name: "marshai_status", arguments: { task_id: id },
        }))).toMatchObject({ ...expected, is_active: false });
        expect(parseToolJson(await fresh.client.callTool({
          name: "marshai_resume", arguments: { task_id: id, prompt: "Continue" },
        }))).toMatchObject({ status: "completed", session_id: sessionId, parent_task_id: id });
      } finally {
        await fresh.close();
      }
    } finally {
      await original.close();
    }
  });
});
