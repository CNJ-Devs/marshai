import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GlobalSetupContext } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    gitTemplateDir?: string;
  }
}

/** Pre-creates one committed Git repository shared read-only by unit tests to eliminate repeated git-init overhead. */
export default function globalSetup(project: GlobalSetupContext): () => void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-git-template-"));
  const originalPath = process.env.PATH;
  const cleanup = () => {
    if (originalPath) process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    const templateDir = path.join(root, "repo");
    fs.mkdirSync(templateDir);
    // Git environment overrides can redirect the index or take precedence over user.name and user.email.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_")) delete env[key];
    }
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = os.devNull;
    const options = { cwd: templateDir, env, stdio: "ignore" as const };
    execFileSync("git", ["init"], options);
    execFileSync("git", [
      "-c", "user.name=Test",
      "-c", "user.email=test@example.com",
      "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "init",
    ], options);
    project.provide("gitTemplateDir", templateDir);

    // Resolve Apple's developer-tool shim once for the thousands of Git calls in these suites.
    // Keep custom Git installations and every other command on the caller's PATH.
    if (process.platform === "darwin" && originalPath &&
        spawnSync("/usr/bin/which", ["git"], { encoding: "utf8" }).stdout?.trim() === "/usr/bin/git") {
      const git = spawnSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8" });
      if (git.status === 0 && path.isAbsolute(git.stdout.trim())) {
        fs.symlinkSync(git.stdout.trim(), path.join(root, "git"));
        process.env.PATH = root + path.delimiter + originalPath;
      }
    }
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}
