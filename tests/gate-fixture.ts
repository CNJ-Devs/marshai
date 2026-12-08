import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach } from "vitest";
import type { PolicyResolutionOptions } from "../src/gate.js";
import type { TaskRecord } from "../src/types.js";

const tempDirs: string[] = [];

export function makeTempDir(prefix = "marshai-gate-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function isolatedPolicyOptions(): PolicyResolutionOptions {
  return {
    marshaiHome: makeTempDir("marshai-iso-home-"),
    env: {},
  };
}

export function git(repoDir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

let emptyGitTemplate: string | undefined;

export function initGitRepo(files: Record<string, string>): string {
  const repo = makeTempDir();
  if (!emptyGitTemplate) {
    emptyGitTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-gate-tmpl-"));
    git(emptyGitTemplate, "init");
  }
  fs.cpSync(emptyGitTemplate, repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  return repo;
}

export function makeTaskRecord(
  repo: string,
  overrides: Partial<TaskRecord> = {}
): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "tsk_gate_test",
    kind: "run",
    executor: "codex",
    adapter: "codex",
    cwd: repo,
    status: "completed",
    createdAt: now,
    updatedAt: now,
    logPath: path.join(repo, "output.log"),
    outputPath: path.join(repo, "last-message.txt"),
    result: {
      status: "completed",
      summary: "Done",
      changed_files: [],
      commands_run: [],
      blockers: [],
      next_steps: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (emptyGitTemplate) fs.rmSync(emptyGitTemplate, { recursive: true, force: true });
});
