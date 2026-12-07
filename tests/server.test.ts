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
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-mcp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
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

describe("MarshAI MCP Server", () => {
  it("lists tools and handles marshai_list, marshai_run, marshai_status, and marshai_resume", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_mcp_1"}\n');
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: args.includes("resume") ? "Resumed ok" : "Initial ok",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "marshai_cancel",
      "marshai_list",
      "marshai_resume",
      "marshai_review",
      "marshai_run",
      "marshai_status",
    ]);

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse(
      (listRes.content[0] as { text: string }).text
    ) as {
      default_executor: string;
      session: { role: string; depth: number; max_depth: number; task_id: string | null };
      policy: { allowSelfDelegation: boolean; rules: Array<{ id: string }> } | null;
      executors: Array<{ name: string; role?: string; tags?: string[] }>;
    };
    expect(listData.default_executor).toBe("codex");
    expect(listData.session).toEqual({
      role: "commander",
      depth: 0,
      max_depth: 1,
      task_id: null,
    });
    expect(listData.policy?.allowSelfDelegation).toBe(true);
    expect(listData.policy?.rules.length).toBeGreaterThan(0);
    expect(listData.executors[0]?.role).toBeTruthy();

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Do task", effort: "medium", wait_ms: 5000 },
    });
    const runData = JSON.parse(
      (runRes.content[0] as { text: string }).text
    ) as {
      task_id: string;
      status: string;
      effort?: string;
      worktree_path: string | null;
      result: { summary: string };
    };
    expect(runData.status).toBe("completed");
    expect(runData.effort).toBe("medium");
    expect(runData.worktree_path).toBeNull();
    expect(runData.result.summary).toBe("Initial ok");

    const statusRes = await client.callTool({
      name: "marshai_status",
      arguments: { task_id: runData.task_id },
    });
    const statusData = JSON.parse(
      (statusRes.content[0] as { text: string }).text
    ) as { task_id: string; session_id: string; worktree_path: string | null };
    expect(statusData.task_id).toBe(runData.task_id);
    expect(statusData.session_id).toBe("ses_mcp_1");
    expect(statusData.worktree_path).toBeNull();

    const resumeRes = await client.callTool({
      name: "marshai_resume",
      arguments: {
        task_id: runData.task_id,
        prompt: "Follow up",
        wait_ms: 5000,
      },
    });
    const resumeData = JSON.parse(
      (resumeRes.content[0] as { text: string }).text
    ) as { result: { summary: string } };
    expect(resumeData.result.summary).toBe("Resumed ok");

    await client.close();
    await server.close();
  });

  it("reports executor session context and blocks nested marshai_run/review calls", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let spawnCount = 0;
    const fakeSpawn: SpawnFn = () => {
      spawnCount += 1;
      return new FakeChildProcess() as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: {
        MARSHAI_ROLE: "executor",
        MARSHAI_DEPTH: "1",
        MARSHAI_TASK_ID: "tsk_parent",
      },
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse((listRes.content[0] as { text: string }).text) as {
      session: { role: string; depth: number; max_depth: number; task_id: string | null };
    };
    expect(listData.session).toEqual({
      role: "executor",
      depth: 1,
      max_depth: 1,
      task_id: "tsk_parent",
    });

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Should be blocked" },
    });
    expect(runRes.isError).toBe(true);
    expect((runRes.content[0] as { text: string }).text).toMatch(
      /Nested MarshAI delegation is blocked/
    );

    const reviewRes = await client.callTool({
      name: "marshai_review",
      arguments: { cwd: repo },
    });
    expect(reviewRes.isError).toBe(true);
    expect((reviewRes.content[0] as { text: string }).text).toMatch(
      /Nested MarshAI delegation is blocked/
    );

    expect(spawnCount).toBe(0);

    await client.close();
    await server.close();
  });
});
