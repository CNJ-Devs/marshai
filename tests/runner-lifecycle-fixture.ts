import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, inject, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import type { SpawnFn } from "../src/types.js";

function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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
