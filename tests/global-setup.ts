import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GlobalSetupContext } from "vitest/node";
import { stripGitLocationEnv } from "../src/worktree.js";

declare module "vitest" {
  export interface ProvidedContext {
    gitTemplateDir?: string;
  }
}

/** Pre-creates one committed Git repository shared read-only by unit tests to eliminate repeated git-init overhead. */
export default function globalSetup(project: GlobalSetupContext): () => void {
  const templateDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "marshai-git-template-")
  );
  const cleanEnv = stripGitLocationEnv(process.env);
  execFileSync("git", ["init"], { cwd: templateDir, env: cleanEnv, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: templateDir, env: cleanEnv, stdio: "ignore" }
  );
  project.provide("gitTemplateDir", templateDir);
  return () => {
    fs.rmSync(templateDir, { recursive: true, force: true });
  };
}
