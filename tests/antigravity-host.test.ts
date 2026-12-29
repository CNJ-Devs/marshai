import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  isAntigravityLsAvailable,
  parseLoopbackLsAddress,
  refreshAntigravityMcpServers,
} from "../src/hosts/antigravity.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { runSetup } from "../src/setup.js";
import type { SpawnFn } from "../src/types.js";
import { buildTriagePrompt, resolveTaskFilePath } from "../ui/src/utils.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-agy-host-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class HangingChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 999999;
  kill(): boolean {
    this.emit("close", null);
    return true;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity host helpers, open_board hints & UI path containment (PR #26)", () => {
  it("validates loopback-only Antigravity LS addresses and refuses non-loopback hosts", () => {
    expect(parseLoopbackLsAddress("localhost:5387")).toEqual({
      host: "localhost",
      port: 5387,
      origin: "http://localhost:5387",
    });
    expect(parseLoopbackLsAddress("127.0.0.1:42000")).toEqual({
      host: "127.0.0.1",
      port: 42000,
      origin: "http://127.0.0.1:42000",
    });
    expect(parseLoopbackLsAddress("[::1]:5387")).toEqual({
      host: "[::1]",
      port: 5387,
      origin: "http://[::1]:5387",
    });
    expect(parseLoopbackLsAddress("https://127.0.0.1:5387")).toEqual({
      host: "127.0.0.1",
      port: 5387,
      origin: "https://127.0.0.1:5387",
    });

    // Reject non-loopback, credentials, paths, queries, fragments, invalid ports
    expect(parseLoopbackLsAddress("evil.example.com:5387")).toBeNull();
    expect(parseLoopbackLsAddress("192.168.1.5:5387")).toBeNull();
    expect(parseLoopbackLsAddress("0.0.0.0:5387")).toBeNull();
    expect(parseLoopbackLsAddress("http://user:pass@localhost:5387")).toBeNull();
    expect(parseLoopbackLsAddress("localhost:5387@evil.com")).toBeNull();
    expect(parseLoopbackLsAddress("http://localhost:5387/extra")).toBeNull();
    expect(parseLoopbackLsAddress("http://localhost:5387?a=1")).toBeNull();
    expect(parseLoopbackLsAddress("http://localhost:5387#frag")).toBeNull();
    expect(parseLoopbackLsAddress("localhost:0")).toBeNull();
    expect(parseLoopbackLsAddress("localhost:99999")).toBeNull();
    expect(parseLoopbackLsAddress("localhost")).toBeNull();

    expect(
      isAntigravityLsAvailable({
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_123",
      })
    ).toBe(true);
    expect(
      isAntigravityLsAvailable({
        ANTIGRAVITY_LS_ADDRESS: "evil.example.com:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_123",
      })
    ).toBe(false);
    expect(
      isAntigravityLsAvailable({
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
      })
    ).toBe(false);
  });

  it("calls RefreshMcpServers over loopback with CSRF token and handles failures safely", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
      redirect?: RequestRedirect;
    }> = [];
    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: (init?.headers as Record<string, string>) ?? {},
        body: String(init?.body ?? ""),
        redirect: init?.redirect,
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const okRes = await refreshAntigravityMcpServers({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-xyz",
      },
      fetchFn: okFetch,
    });
    expect(okRes).toEqual({ attempted: true, refreshed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "http://127.0.0.1:5387/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
    );
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.headers["x-codeium-csrf-token"]).toBe("csrf-secret-xyz");
    expect(calls[0]?.body).toBe("{}");

    // Non-loopback or missing/whitespace CSRF token must NEVER call fetch
    const blockedRes = await refreshAntigravityMcpServers({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "attacker.invalid:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-xyz",
      },
      fetchFn: okFetch,
    });
    expect(blockedRes.attempted).toBe(false);
    expect(blockedRes.refreshed).toBe(false);

    const blankCsrf = await refreshAntigravityMcpServers({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "   ",
      },
      fetchFn: okFetch,
    });
    expect(blankCsrf.attempted).toBe(false);
    expect(calls).toHaveLength(1);

    // HTTP 500 & thrown network/redirect errors degrade gracefully without throwing
    const errRes = await refreshAntigravityMcpServers({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-xyz",
      },
      fetchFn: (async () => new Response("boom", { status: 500 })) as typeof fetch,
    });
    expect(errRes.attempted).toBe(true);
    expect(errRes.refreshed).toBe(false);
    expect(errRes.reason).toContain("500");

    const redirectReject = await refreshAntigravityMcpServers({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf-secret-xyz",
      },
      fetchFn: (async () => {
        throw new TypeError("redirect mode is set to error");
      }) as typeof fetch,
    });
    expect(redirectReject.attempted).toBe(true);
    expect(redirectReject.refreshed).toBe(false);
    expect(redirectReject.reason).toContain("redirect");
  });

  it("clears restartRequired in runSetup when Antigravity RefreshMcpServers succeeds", async () => {
    const home = makeTempDir("marshai-setup-agy-");
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    const fakePkgRoot = makeTempDir("marshai-pkg-");
    const fakeEntry = path.join(fakePkgRoot, "dist", "index.js");
    fs.mkdirSync(path.dirname(fakeEntry), { recursive: true });
    fs.writeFileSync(fakeEntry, "#!/usr/bin/env node\n", "utf8");

    let refreshCalled = 0;
    const report = await runSetup({
      hosts: ["antigravity"],
      homeDir: home,
      configPath: path.join(home, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: fakePkgRoot,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: {
        PATH: "",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_setup_1",
      },
      commandLookup: () => null,
      fetchFn: (async () => {
        refreshCalled += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    expect(report.ok).toBe(true);
    expect(refreshCalled).toBe(1);
    const agyHost = report.hosts.find((h) => h.host === "antigravity");
    expect(agyHost?.status).toBe("created");
    expect(agyHost?.restartRequired).toBe(false);
    expect(agyHost?.message).toContain("RefreshMcpServers");

    // Re-running with unchanged config or dryRun must NOT invoke refresh again
    const unchangedReport = await runSetup({
      hosts: ["antigravity"],
      homeDir: home,
      configPath: path.join(home, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: fakePkgRoot,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: {
        PATH: "",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_setup_1",
      },
      commandLookup: () => null,
      fetchFn: (async () => {
        refreshCalled += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(unchangedReport.hosts[0]?.status).toBe("unchanged");
    expect(refreshCalled).toBe(1);

    // Failed refresh keeps restartRequired=true and ok=true
    const home2 = makeTempDir("marshai-setup-agy-fail-");
    fs.mkdirSync(path.join(home2, ".gemini", "config"), { recursive: true });
    const dryRunReport = await runSetup({
      hosts: ["antigravity"],
      homeDir: home2,
      configPath: path.join(home2, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: fakePkgRoot,
      dryRun: true,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: {
        PATH: "",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_setup_1",
      },
      commandLookup: () => null,
      fetchFn: (async () => {
        refreshCalled += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    expect(dryRunReport.ok).toBe(true);
    expect(refreshCalled).toBe(1);

    const failedRefreshReport = await runSetup({
      hosts: ["antigravity"],
      homeDir: home2,
      configPath: path.join(home2, ".config", "marshai", "config.json"),
      entrypoint: fakeEntry,
      packageRoot: fakePkgRoot,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
      env: {
        PATH: "",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: "tok_setup_1",
      },
      commandLookup: () => null,
      fetchFn: (async () => new Response("err", { status: 500 })) as typeof fetch,
    });
    expect(failedRefreshReport.ok).toBe(true);
    expect(failedRefreshReport.hosts[0]?.restartRequired).toBe(true);
  });

  it("emits host-adaptive open_board hints on running marshai_run and marshai_mission create/add", async () => {
    const home = makeTempDir("marshai-hints-home-");
    const repo = makeTempDir("marshai-hints-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const children: HangingChildProcess[] = [];
    const hangingSpawn: SpawnFn = () => {
      const child = new HangingChildProcess();
      children.push(child);
      child.stdin.resume();
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: hangingSpawn });
    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      runner,
      env: { MARSHAI_HOST: "antigravity" },
    });
    const client = new Client({ name: "antigravity-desktop", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    // 1. Background marshai_run returns Antigravity open_board hint
    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Long task", wait_ms: 0 },
    });
    const runJson = JSON.parse((runRes.content[0] as { text: string }).text) as {
      task_id: string;
      status: string;
      open_board?: string;
    };
    expect(runJson.status).toBe("running");
    expect(runJson.open_board).toContain("marshai_dashboard");
    expect(runJson.open_board).toContain(runJson.task_id);

    // 2. marshai_mission(action="create") and action="add" return legion-scoped open_board hint
    const createRes = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "create", title: "Live UI Test", cwd: repo },
    });
    const createJson = JSON.parse((createRes.content[0] as { text: string }).text) as {
      legion: { legionId: string };
      open_board?: string;
    };
    expect(createJson.open_board).toContain("marshai_dashboard");
    expect(createJson.open_board).toContain(createJson.legion.legionId);

    const addRes = await client.callTool({
      name: "marshai_mission",
      arguments: {
        action: "add",
        legion_id: createJson.legion.legionId,
        name: "coder",
        brief: "Implement feature",
        wait_ms: 0,
      },
    });
    const addJson = JSON.parse((addRes.content[0] as { text: string }).text) as {
      open_board?: string;
    };
    expect(addJson.open_board).toContain("marshai_dashboard");
    expect(addJson.open_board).toContain(createJson.legion.legionId);

    for (const c of children) {
      c.emit("close", 0);
    }
    await client.close();
    await server.close();

    // 3. Terminal marshai_run omits open_board; non-Antigravity host (codex) emits `marshai ui --open` on legion create
    const fastSpawn: SpawnFn = (_cmd, args) => {
      const child = new HangingChildProcess();
      const outIdx = args.indexOf("-o");
      const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
      child.stdin.resume();
      child.stdin.on("end", () => {
        if (outPath) {
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              status: "completed",
              summary: "Fast done",
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };
    const fastRunner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fastSpawn });
    const codexServer = createMarshaiServer({
      marshaiHome: home,
      configPath,
      runner: fastRunner,
      env: { MARSHAI_HOST: "codex" },
    });
    const codexClient = new Client({ name: "codex-cli", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([codexServer.connect(st2), codexClient.connect(ct2)]);

    const termRun = await codexClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Fast task", wait_ms: 5000 },
    });
    const termJson = JSON.parse((termRun.content[0] as { text: string }).text) as {
      status: string;
      open_board?: string;
    };
    expect(termJson.status).toBe("completed");
    expect(termJson.open_board).toBeUndefined();

    const codexLegion = await codexClient.callTool({
      name: "marshai_mission",
      arguments: { action: "create", title: "Codex Legion", cwd: repo },
    });
    const codexLegionJson = JSON.parse((codexLegion.content[0] as { text: string }).text) as {
      open_board?: string;
    };
    expect(codexLegionJson.open_board).toContain("marshai ui --open");

    await codexClient.close();
    await codexServer.close();
  });

  it("safely resolves changed_files strictly inside verified workspace and builds triage prompts", () => {
    expect(resolveTaskFilePath("/Users/dev/repo", "src/server.ts")).toBe(
      "/Users/dev/repo/src/server.ts"
    );
    expect(resolveTaskFilePath("/Users/dev/repo/", "./src/../src/app.ts")).toBe(
      "/Users/dev/repo/src/app.ts"
    );
    expect(resolveTaskFilePath("/Users/dev/repo", "/Users/dev/repo/README.md")).toBe(
      "/Users/dev/repo/README.md"
    );
    expect(resolveTaskFilePath("C:\\Work\\Repo", "src\\index.ts")).toBe(
      "C:/Work/Repo/src/index.ts"
    );
    expect(resolveTaskFilePath("C:\\Work\\Repo", "c:\\work\\repo\\src\\App.tsx")).toBe(
      "C:/work/repo/src/App.tsx"
    );

    // Traversal, self-dir, UNC, drive-relative, cross-drive, and out-of-workspace paths MUST be rejected
    expect(resolveTaskFilePath("/Users/dev/repo", "../../etc/passwd")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", "src/../../etc/passwd")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", ".")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", "/Users/dev/repo")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", "/etc/passwd")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", "/Users/dev/repo-other/secret.ts")).toBeNull();
    expect(resolveTaskFilePath("/Users/dev/repo", "src/\0evil.ts")).toBeNull();
    expect(resolveTaskFilePath("C:\\Work\\Repo", "D:secret.txt")).toBeNull();
    expect(resolveTaskFilePath("C:\\Work\\Repo", "C:..\\secret.txt")).toBeNull();
    expect(resolveTaskFilePath("C:\\Work\\Repo", "D:\\Work\\Repo\\a.ts")).toBeNull();
    expect(resolveTaskFilePath("C:\\Work\\Repo", "\\\\server\\share\\secret.txt")).toBeNull();
    expect(resolveTaskFilePath("//server/share/repo", "src/a.ts")).toBeNull();

    const baseTask = {
      task_id: "tsk_20261228T000001Z_abc123",
      kind: "run" as const,
      status: "failed" as const,
      executor: "codex",
      adapter: "codex" as const,
      model: "gpt-6.3-astra",
      cwd: "/Users/dev/repo",
      cwd_name: "repo",
      title: "Build failure",
      created_at: "2026-12-28T00:00:01Z",
      updated_at: "2026-12-28T00:00:05Z",
      resume_children_count: 0,
      worktree: true,
      worktree_path: "/Users/dev/wt/1",
      worktree_path_verified: true,
      blockers_count: 1,
      changed_files_count: 0,
      has_raw_output: false,
      error: "Exit code 1",
      log_path: "/tmp/output.log",
      log_bytes: 100,
      last_activity_at: null,
      liveness: "terminal" as const,
      is_active: false,
      cancellable: false,
    };

    const prompt = buildTriagePrompt(baseTask, "Test suite failed", ["Missing env var"]);
    expect(prompt).toContain("tsk_20261228T000001Z_abc123");
    expect(prompt).toContain("/Users/dev/wt/1");
    expect(prompt).toContain("Missing env var");
    expect(prompt).toContain("marshai_resume");

    // Unverified worktree must fall back to cwd
    const unverifiedPrompt = buildTriagePrompt({ ...baseTask, worktree_path_verified: false });
    expect(unverifiedPrompt).toContain("/Users/dev/repo");
    expect(unverifiedPrompt).not.toContain("/Users/dev/wt/1");
  });
});
