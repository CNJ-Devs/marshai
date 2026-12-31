import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, inject, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { probeLocalProcess } from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import type { SpawnFn } from "../src/types.js";

const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out"]);
const RETRYABLE_RM_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "ENOENT"]);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const rawAtomicsWait = Atomics.wait;
const rawHrtime = process.hrtime.bigint;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    rawAtomicsWait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is unavailable.
  }
}

function isSupervisorAlive(pid: number, startedAt?: string): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const probed = probeLocalProcess(pid, startedAt);
  if (!probed.alive) return false;
  if (startedAt && probed.startedAt && probed.startedAt !== startedAt) return false;
  return true;
}

function collectExitingDetachedSupervisors(dir: string): Array<{ pid: number; startedAt?: string }> {
  const tasksDir = path.join(dir, "tasks");
  if (!fs.lstatSync(tasksDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tasksDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const owners = new Map<number, string | undefined>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(tasksDir, entry.name, "meta.json");
    try {
      if (!fs.lstatSync(metaPath, { throwIfNoEntry: false })?.isFile()) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
        detached?: unknown;
        status?: unknown;
        ownerPid?: unknown;
        ownerPidStartedAt?: unknown;
      };
      if (
        meta.detached === true &&
        typeof meta.status === "string" &&
        TERMINAL_TASK_STATUSES.has(meta.status) &&
        typeof meta.ownerPid === "number" &&
        Number.isInteger(meta.ownerPid) &&
        meta.ownerPid > 1 &&
        meta.ownerPid !== process.pid
      ) {
        const startedAt = typeof meta.ownerPidStartedAt === "string" ? meta.ownerPidStartedAt : undefined;
        if (isSupervisorAlive(meta.ownerPid, startedAt)) {
          owners.set(meta.ownerPid, startedAt);
        }
      }
    } catch {
      // Ignore unreadable or partially written metadata during teardown.
    }
  }
  return [...owners.entries()].map(([pid, startedAt]) => ({ pid, startedAt }));
}

function waitForDetachedSupervisors(dir: string, timeoutMs = 1500): void {
  let pending = collectExitingDetachedSupervisors(dir);
  if (pending.length === 0) return;
  const startNs = rawHrtime();
  const maxAttempts = Math.ceil(timeoutMs / 15) + 1;
  for (let attempt = 0; attempt < maxAttempts && pending.length > 0; attempt += 1) {
    pending = pending.filter(({ pid, startedAt }) => isSupervisorAlive(pid, startedAt));
    if (pending.length === 0) return;
    const elapsedMs = Number((rawHrtime() - startNs) / 1_000_000n);
    if (elapsedMs >= timeoutMs) return;
    sleepSync(Math.min(15, timeoutMs - elapsedMs));
  }
}

export function removeTempDir(dir: string): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) waitForDetachedSupervisors(dir);
  const maxAttempts = 20;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !fs.lstatSync(dir, { throwIfNoEntry: false })) return;
      if (!code || !RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(Math.min(100, 15 * (attempt + 1)));
    }
  }
}

export function createTempTracker() {
  const dirs: string[] = [];
  const makeTempDir = (prefix = "marshai-runner-"): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  const cleanupTempDirs = (): void => {
    for (const dir of dirs.splice(0)) {
      removeTempDir(dir);
    }
  };
  return { makeTempDir, cleanupTempDirs };
}

export function isolatedDefaultConfig() {
  const cfg = getDefaultConfig();
  for (const executor of Object.values(cfg.executors)) {
    executor.env = { ...executor.env, PATH: "" };
  }
  return cfg;
}

export function isolatedRunnerEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.HOME = home;
  env.XDG_CONFIG_HOME = home;
  return env;
}

export class FakeChildProcess extends EventEmitter {
  exitCode = null;
  signalCode = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    queueMicrotask(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("close", null);
    });
    return true;
  }
}

export function gitCmd(dir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let repoTemplate: string | undefined;

export function initRepo(repo: string): void {
  try {
    const sharedTemplate = inject("gitTemplateDir");
    if (sharedTemplate && fs.existsSync(sharedTemplate)) {
      fs.cpSync(sharedTemplate, repo, { recursive: true });
      return;
    }
  } catch {
    // Fall back to worker-local template when globalSetup context is absent.
  }
  if (!repoTemplate) {
    repoTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-runner-tmpl-"));
    gitCmd(repoTemplate, "init");
    gitCmd(
      repoTemplate,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init"
    );
  }
  fs.cpSync(repoTemplate, repo, { recursive: true });
}

export function cleanupRepoTemplate(): void {
  if (repoTemplate) {
    removeTempDir(repoTemplate);
    repoTemplate = undefined;
  }
}

// Copy only the immutable starting commit. Linked checkouts must be created in each test's own repository.
export function useRepoTemplate(seed: (repo: string) => string) {
  const { makeTempDir, cleanupTempDirs } = createTempTracker();
  let template: string;
  let base: string;
  beforeAll(() => {
    template = makeTempDir("marshai-repo-template-");
    base = seed(template);
  });
  afterAll(cleanupTempDirs);
  return (repo: string) => {
    fs.cpSync(template, repo, { recursive: true });
    return base;
  };
}

export function setupWorktreeRunner(
  makeTempDir: (prefix?: string) => string,
  onSpawn?: (cwd: string, env: NodeJS.ProcessEnv) => void,
  exitCode = 0
) {
  const home = makeTempDir("marshai-home-");
  const repo = makeTempDir("marshai-repo-");
  const configPath = path.join(home, "config.json");
  saveConfig(getDefaultConfig(), configPath);
  const spawnFn: SpawnFn = (_cmd, _args, opts) => {
    const child = new FakeChildProcess();
    onSpawn?.(String(opts.cwd), opts.env!);
    child.stdin.resume();
    child.stdin.on("end", () => {
      // An executor-reported path must never redirect gate evaluation or resume.
      child.stdout.end(JSON.stringify({ thread_id: "ses_wt", worktree_path: repo }));
      child.stderr.end();
      child.emit("close", exitCode);
    });
    return child as unknown as ChildProcess;
  };
  const runner = new TaskRunner({
    marshaiHome: home,
    configPath,
    spawnFn,
    env: isolatedRunnerEnv(home),
  });
  return { home, repo, runner, configPath };
}

export function setupFinalSaveFailure(makeTempDir: (prefix?: string) => string) {
  const { home, repo, configPath } = setupWorktreeRunner(makeTempDir);
  const spawnFn: SpawnFn = () => {
    const child = new FakeChildProcess();
    child.stdin.resume();
    child.stdin.on("end", () => {
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  };
  const runner = new TaskRunner({
    marshaiHome: home,
    configPath,
    spawnFn,
    env: isolatedRunnerEnv(home),
  });
  const rename = fs.renameSync;
  const initialWrites = new Set<string>();
  const metadata = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    const dest = String(to);
    if (path.basename(dest) === "meta.json") {
      if (initialWrites.has(dest)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      initialWrites.add(dest);
    }
    rename(from, to);
  });
  return { runner, repo, metadata };
}
