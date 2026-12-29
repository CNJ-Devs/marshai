import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmHighRiskAction } from "../src/hosts/primitives.js";
import { loadTask } from "../src/store.js";
import { formatWorktreeVisibility } from "../src/wait.js";
import { createLeasedWorktree, createManagedWorktree } from "../src/worktree.js";
import { inspectSetup, updateSetupTrust } from "../src/worktree-setup.js";
import {
  cleanupRepoTemplate, createTempTracker, gitCmd, initRepo, setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
let home: string, repo: string;
let runner: ReturnType<typeof setupWorktreeRunner>["runner"];
let spawned: NodeJS.ProcessEnv[];

beforeEach(() => {
  vi.stubEnv("PORT", undefined);
  spawned = [];
  const fixture = setupWorktreeRunner(makeTempDir, (_, env) => spawned.push(env));
  home = fs.realpathSync.native(fixture.home);
  repo = fs.realpathSync.native(fixture.repo);
  runner = fixture.runner;
  initRepo(repo);
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});
afterAll(cleanupRepoTemplate);

function write(name: string, text: string) {
  const file = path.join(repo, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function commit() {
  gitCmd(repo, "add", ".");
  gitCmd(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture");
  return gitCmd(repo, "rev-parse", "HEAD");
}
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "trust", ...args], {
    env: { ...process.env, MARSHAI_HOME: home }, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}
const run = (extraEnv?: Record<string, string>, baseRef?: string) =>
  runner.run({ cwd: repo, prompt: "edit", worktree: true, waitMs: 5000, extraEnv, baseRef });
const setupFile = ".marshai/setup.json";
const script = "scripts/setup.mjs";
const marker = `import fs from 'node:fs';
const { MARSHAI_SLOT, MARSHAI_WORKTREE_ID, PORT, DEFAULT_VALUE, STEP } = process.env;
fs.writeFileSync("marker", JSON.stringify({ MARSHAI_SLOT, MARSHAI_WORKTREE_ID, PORT, DEFAULT_VALUE, STEP }));
`;
function approve() {
  updateSetupTrust(home, repo, inspectSetup(repo)!);
}

describe("worktree warm-up containment", () => {
  it("copies literal paths, nested directories and empty directories without shell expansion", async () => {
    write(".worktreeinclude", "  # comment\r\n\n ./local file \r\n cache/\nabsent\n$(touch surprise)\n");
    write("local file", "local");
    write("cache/nested/file", "nested");
    write("$(touch surprise)", "literal");
    fs.mkdirSync(path.join(repo, "cache/empty"));
    const task = await run();
    expect(task.worktreeSetup).toBeUndefined();
    const root = task.worktreePath!;
    for (const name of ["local file", "cache/nested/file", "$(touch surprise)"]) {
      expect(fs.readFileSync(path.join(root, name))).toEqual(fs.readFileSync(path.join(repo, name)));
    }
    expect(fs.statSync(path.join(root, "cache/empty")).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(root, "surprise"))).toBe(false);
  });

  it.each(["../outside", "a/../b", "/etc/passwd", "C:\\outside", ".git", "./.git/config", "a/.Git/config", "."])(
    "rejects %s and releases the allocation", async name => {
      write(".worktreeinclude", name);
      await expect(run()).rejects.toThrow(/unsafe|refusing/i);
      expect(spawned).toHaveLength(0);
      expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([]);
      expect(fs.readdirSync(path.join(home, "worktree-slots"))).toEqual([]);
    }
  );

  it.each(["source", "nested", "destination", "manifest"])("blocks %s symlinks", async kind => {
    const outside = makeTempDir();
    const sentinel = path.join(outside, "file");
    fs.writeFileSync(sentinel, "outside");
    write(".worktreeinclude", kind === "source" ? "cache/file" : "cache");
    if (kind === "manifest") {
      fs.unlinkSync(path.join(repo, ".worktreeinclude"));
      fs.symlinkSync(sentinel, path.join(repo, ".worktreeinclude"));
    } else if (kind === "nested") {
      write("cache/ok", "ok");
      fs.symlinkSync(sentinel, path.join(repo, "cache/link"));
    } else {
      fs.symlinkSync(outside, path.join(repo, "cache"), "dir");
      if (kind === "destination") {
        commit();
        fs.unlinkSync(path.join(repo, "cache"));
        write("cache/file", "changed");
      }
    }
    await expect(run()).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("outside");
    expect(spawned).toHaveLength(0);
  });
});

describe("explicit content approval", () => {
  it("checks, approves and revokes via CLI, invalidating on single-byte config or script edits", async () => {
    write(script, marker);
    write(setupFile, JSON.stringify({
      setup: ["node ./scripts/setup.mjs"], copy: ["local"],
      env: { DEFAULT_VALUE: "ok", PORT: "1", MARSHAI_SLOT: "9" },
    }));
    commit();
    write("local", "untracked");
    const store = path.join(home, "trusted-setups.json");
    expect(cli("--status", repo)).toMatch(/Untrusted/);
    expect(fs.existsSync(store)).toBe(false);
    const blocked = await run();
    expect(loadTask(blocked.taskId, home)?.worktreeSetup).toMatchObject({
      status: "untrusted", warning: expect.stringContaining("marshai trust"),
    });
    expect(formatWorktreeVisibility(blocked).worktree_setup).toEqual(blocked.worktreeSetup);
    expect(spawned[0].DEFAULT_VALUE).toBeUndefined();
    expect(fs.existsSync(path.join(blocked.worktreePath!, "local"))).toBe(false);
    expect(fs.existsSync(path.join(blocked.worktreePath!, "marker"))).toBe(false);

    const approved = cli(path.join(repo, "scripts"));
    expect(approved).toContain("node ./scripts/setup.mjs");
    expect(approved).toContain(script);
    const record = JSON.parse(fs.readFileSync(store, "utf8"))[repo];
    expect(record).toMatchObject({
      approvedAt: expect.any(String), sha256: expect.stringMatching(/^[a-f0-9]{64}$/), referencedFiles: [script],
    });
    expect(approved).toContain(record.sha256);
    expect(cli(repo, "--status")).toMatch(/\nTrusted/);
    const task = await run();
    expect(task.worktreeSetup?.status).toBe("completed");
    const expected = { MARSHAI_SLOT: "0", MARSHAI_WORKTREE_ID: task.taskId, PORT: "3100", DEFAULT_VALUE: "ok" };
    expect(JSON.parse(fs.readFileSync(path.join(task.worktreePath!, "marker"), "utf8"))).toEqual(expected);
    expect(spawned[1]).toMatchObject(expected);
    expect(fs.readFileSync(path.join(task.worktreePath!, "local"), "utf8")).toBe("untracked");

    write(script, marker.replace("marker", "markeR"));
    expect(cli("--status", repo)).toMatch(/Untrusted/);
    const changed = await run();
    expect(changed.worktreeSetup?.status).toBe("untrusted");
    expect(fs.existsSync(path.join(changed.worktreePath!, "marker"))).toBe(false);
    write(script, marker);
    fs.appendFileSync(path.join(repo, setupFile), " ");
    expect((await run()).worktreeSetup?.status).toBe("untrusted");
    gitCmd(repo, "restore", setupFile);
    expect(cli(repo, "--revoke")).toMatch(/revoked/);
    expect(cli(repo, "--status")).toMatch(/Untrusted/);
    expect((await run()).worktreeSetup?.status).toBe("untrusted");
  }, 20000);

  it("resolves structured cwd and honors caller PORT over command and setup defaults", async () => {
    write(script, marker);
    write(setupFile, JSON.stringify({
      setup: [{ command: process.execPath, args: ["setup.mjs"], cwd: "./scripts", env: { STEP: "yes", PORT: "7" } }],
      basePort: 4500,
    }));
    commit();
    approve();
    for (const port of [undefined, "9100"]) {
      const task = await run(port ? { PORT: port } : {});
      const expected = { MARSHAI_SLOT: "0", PORT: port ?? "4500", MARSHAI_WORKTREE_ID: task.taskId };
      expect(spawned.at(-1)).toMatchObject(expected);
      expect(spawned.at(-1)?.STEP).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(path.join(task.worktreePath!, "scripts/marker"), "utf8")))
        .toEqual({ ...expected, STEP: "yes" });
    }
  });

  it("hashes sorted unique local executables, quoted paths, bare arguments and option values", () => {
    write("run", "run");
    write("scripts/a b", "a");
    write("z.sh", "z");
    write(setupFile, JSON.stringify({ setup: ["./run 'scripts/a b'", "sh ./z.sh", { command: "node", args: ["--require=./run", "z.sh"] }] }));
    expect(inspectSetup(repo)?.referencedFiles).toEqual(["run", "scripts/a b", "z.sh"]);
  });

  it.each([
    { basePort: 1023 }, { basePort: 60001 }, { basePort: 1234.5 }, { extra: "oops" },
    { setup: [{ command: "node", shell: true }] }, { setup: ["sh ../escape.sh"] },
    { setup: [{ command: "node", cwd: "../" }] }, { copy: [".git/config"] },
    { setup: ["sh -c 'node scripts/setup.mjs'"] }, { setup: ["node /outside/script.mjs"] },
  ])("rejects invalid setup %j", config => {
    write(setupFile, JSON.stringify(config));
    expect(() => inspectSetup(repo)).toThrow();
  });

  it("rejects redirected script and trust files even when the target bytes match", async () => {
    write(script, marker);
    write(setupFile, JSON.stringify({ setup: ["node scripts/setup.mjs"] }));
    commit();
    approve();
    const trust = path.join(home, "trusted-setups.json");
    const other = path.join(makeTempDir(), "other");
    fs.renameSync(trust, other);
    fs.symlinkSync(other, trust);
    expect(() => approve()).toThrow(/symlink/i);
    expect((await run()).worktreeSetup?.status).toBe("untrusted");
    fs.unlinkSync(trust);
    fs.renameSync(other, trust);
    const file = path.join(repo, script);
    fs.renameSync(file, other);
    fs.symlinkSync(other, file);
    expect(() => approve()).toThrow(/symlink/i);
    expect((await run()).worktreeSetup?.status).toBe("untrusted");
  });

  it("blocks a checkout with different script bytes and keeps base_commit across resume", async () => {
    write(script, marker);
    write(setupFile, JSON.stringify({ setup: ["node scripts/setup.mjs"] }));
    const base = commit();
    gitCmd(repo, "branch", "earlier", base);
    write(script, marker + "\n");
    commit();
    approve();
    const task = await run(undefined, "earlier");
    expect(task.gitSnapshot?.base_commit).toBe(base);
    expect(task.worktreeSetup?.status).toBe("untrusted");
    expect(fs.existsSync(path.join(task.worktreePath!, "marker"))).toBe(false);
    gitCmd(task.worktreePath!, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "advance");
    const resumed = await runner.resume({ taskId: task.taskId, prompt: "again", waitMs: 5000 });
    expect(resumed.gitSnapshot?.base_commit).toBe(base);
    expect(resumed.gitSnapshot?.head_commit).not.toBe(base);
    const checkout = createManagedWorktree(repo, "branch", home, { branchName: "feature", baseRef: base });
    expect(gitCmd(checkout.worktreePath, "branch", "--show-current")).toBe("feature");
    expect(checkout.headCommit).toBe(base);
    expect(() => createManagedWorktree(repo, "bad", home, { baseRef: "--help" })).toThrow(/base ref/);
  });

  it("checks the actual files again between setup commands", async () => {
    write(script, marker);
    write("modify.mjs", "import fs from 'node:fs'; fs.appendFileSync('scripts/setup.mjs', ' ');");
    write(setupFile, JSON.stringify({ setup: ["node modify.mjs", "node scripts/setup.mjs"] }));
    commit();
    approve();
    const task = await run();
    expect(task.worktreeSetup?.status).toBe("untrusted");
    expect(fs.existsSync(path.join(task.worktreePath!, "marker"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, script), "utf8")).toBe(marker);
  });

  it("cleans up a failed setup before an executor can start", async () => {
    write(setupFile, JSON.stringify({ setup: [{ command: process.execPath, args: ["-e", "process.exit(2)"] }] }));
    approve();
    await expect(run()).rejects.toThrow(/setup failed/);
    expect(spawned).toHaveLength(0);
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([]);
    expect(fs.readdirSync(path.join(home, "worktree-slots"))).toEqual([]);
  });

  it("gives concurrent runner calls matching slot values in setup and executor environments", async () => {
    write(script, marker);
    write(setupFile, JSON.stringify({ setup: ["node scripts/setup.mjs"] }));
    commit();
    approve();
    const tasks = await Promise.all([run(), run()]);
    expect(spawned.map(env => env.MARSHAI_SLOT).sort()).toEqual(["0", "1"]);
    for (const task of tasks) {
      const env = spawned.find(entry => entry.MARSHAI_WORKTREE_ID === task.taskId)!;
      const expected = { MARSHAI_WORKTREE_ID: task.taskId, MARSHAI_SLOT: env.MARSHAI_SLOT, PORT: env.MARSHAI_SLOT === "0" ? "3100" : "3110" };
      expect(env).toMatchObject(expected);
      expect(JSON.parse(fs.readFileSync(path.join(task.worktreePath!, "marker"), "utf8"))).toEqual(expected);
    }
  });

  it("reserves distinct lowest slots for overlapping leases and reuses a released gap", async () => {
    const first = createLeasedWorktree(repo, "one", home);
    const second = createLeasedWorktree(repo, "two", home);
    try {
      const both = await Promise.all([first.warmUp({}), second.warmUp({})]);
      expect(both.map(r => r.dynamic)).toEqual([
        { MARSHAI_SLOT: "0", MARSHAI_WORKTREE_ID: "one", PORT: "3100" },
        { MARSHAI_SLOT: "1", MARSHAI_WORKTREE_ID: "two", PORT: "3110" },
      ]);
      first.lease.release();
      const task = await run();
      expect(spawned[0]).toMatchObject({ MARSHAI_SLOT: "0", PORT: "3100", MARSHAI_WORKTREE_ID: task.taskId });
    } finally {
      first.lease.release();
      second.lease.release();
    }
  });
});

it("denies unsupported, disabled, disconnected and MethodNotFound elicitation in fail-closed mode", async () => {
  const elicitInput = vi.fn().mockRejectedValue(new McpError(ErrorCode.MethodNotFound, "missing"));
  const server = { isConnected: vi.fn(() => true), server: { elicitInput } } as unknown as McpServer;
  const req = { action: "setup", message: "Approve?", detail: "setup", mode: "fail-closed" as const };
  const supported = { capabilities: { elicitation: { form: {} } } };
  const denied = { allowed: false, source: "skipped", reason: expect.any(String) };
  expect(await confirmHighRiskAction(server, {}, req)).toEqual(denied);
  expect(await confirmHighRiskAction(server, { ...supported, features: { elicitations: false } }, req)).toEqual(denied);
  expect(elicitInput).not.toHaveBeenCalled();
  expect(await confirmHighRiskAction(server, supported, req)).toEqual(denied);
  expect(elicitInput).toHaveBeenCalledTimes(1);
  vi.mocked(server.isConnected).mockReturnValue(false);
  expect(await confirmHighRiskAction(server, supported, req)).toEqual(denied);
  expect(await confirmHighRiskAction(server, supported, { ...req, mode: undefined })).toEqual({ allowed: true, source: "skipped" });
});
