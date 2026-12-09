import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { cmdWorktree } from "../src/index.js";
import {
  cleanManagedWorktrees,
  createManagedWorktree,
  getWorktreesRoot,
  listManagedWorktrees,
  stripGitLocationEnv,
} from "../src/worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: stripGitLocationEnv(process.env),
    encoding: "utf8",
  }).trim();
}

function initCommittedRepo(repo: string): void {
  try {
    const sharedTemplate = inject("gitTemplateDir");
    if (sharedTemplate && fs.existsSync(sharedTemplate)) {
      fs.cpSync(sharedTemplate, repo, { recursive: true });
      return;
    }
  } catch {
    // Fall back when globalSetup context is absent.
  }
  git(repo, "init");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init");
}

describe("worktree clean forced & symlink fail-closed CLI", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-wt-cli-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    initCommittedRepo(repo);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function runCli(args: string[]) {
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...parts: unknown[]) => logs.push(parts.map(String).join(" ")));
    const errSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...parts: unknown[]) => errors.push(parts.map(String).join(" ")));
    process.exitCode = undefined;
    try {
      cmdWorktree(args, { marshaiHome: home });
      return {
        exitCode: process.exitCode ?? 0,
        stdout: logs.join("\n"),
        stderr: errors.join("\n"),
      };
    } finally {
      process.exitCode = undefined;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it("blocks explicit dirty targets unless --force, and keeps symlink entries/roots fail-closed", () => {
    const dirty = createManagedWorktree(repo, "tsk_dirty", home);
    fs.writeFileSync(path.join(dirty.worktreePath, "dirty.txt"), "keep", "utf8");

    const ext = path.join(home, "external");
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(ext, "sentinel.txt"), "precious", "utf8");
    fs.symlinkSync(ext, path.join(getWorktreesRoot(home), "tsk_link"), "dir");

    expect(runCli(["clean", "tsk_dirty", "--json"]).exitCode).toBe(1);
    expect(fs.existsSync(dirty.worktreePath)).toBe(true);

    expect(runCli(["clean", "tsk_dirty", "--force", "--json"]).exitCode).toBe(0);
    expect(fs.existsSync(dirty.worktreePath)).toBe(false);

    expect(runCli(["clean", "tsk_link", "--force", "--json"]).exitCode).toBe(1);
    const forcedBatch = runCli(["clean", "--all", "--force", "--json"]);
    expect(forcedBatch.exitCode).toBe(1);
    expect(JSON.parse(forcedBatch.stdout)).toMatchObject({ ok: false, error_count: 1 });
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");

    const symHome = path.join(home, "sym-home");
    fs.mkdirSync(symHome, { recursive: true });
    fs.symlinkSync(ext, path.join(symHome, "worktrees"), "dir");
    expect(() => listManagedWorktrees(symHome)).toThrow(/symlink/i);
    expect(cleanManagedWorktrees({ all: true, force: true, marshaiHome: symHome }).ok).toBe(false);
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");

    // Injected enumeration error (EACCES) in `--json` dry-run still returns structured JSON & exit 1
    const origReaddir = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === getWorktreesRoot(home)) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return origReaddir(p, opts as never);
    }) as typeof fs.readdirSync);
    const enumFail = runCli(["clean", "--all", "--dry-run", "--json"]);
    vi.restoreAllMocks();
    expect(enumFail.exitCode).toBe(1);
    expect(JSON.parse(enumFail.stdout)).toMatchObject({
      ok: false,
      error_count: 1,
      error: expect.stringContaining("EACCES"),
    });
  });
});
