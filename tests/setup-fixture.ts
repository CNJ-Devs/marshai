import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { DoctorSummaryEntry } from "../src/setup.js";
import type { SpawnFn } from "../src/types.js";

export function createTempDirTracker(defaultPrefix = "marshai-setup-") {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix = defaultPrefix): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
  const cleanupTempDirs = (): void => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  return { makeTempDir, cleanupTempDirs };
}

export function makeExecutable(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

export function createFakePackageRoot(baseDir: string): {
  packageRoot: string;
  entrypoint: string;
  skillSource: string;
} {
  const packageRoot = path.join(baseDir, "pkg");
  const distDir = path.join(packageRoot, "dist");
  const skillSource = path.join(packageRoot, "skills", "marshai");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(skillSource, { recursive: true });
  const entrypoint = path.join(distDir, "index.js");
  fs.writeFileSync(entrypoint, "#!/usr/bin/env node\n", "utf8");
  fs.writeFileSync(path.join(skillSource, "SKILL.md"), "# MarshAI Skill\n", "utf8");
  return { packageRoot, entrypoint, skillSource };
}

export function createNodeCliShim(
  binDir: string,
  name: string,
  stateFile: string,
  scriptBody: string
): string {
  const shimPath = path.join(binDir, name);
  return makeExecutable(
    shimPath,
    `#!${process.execPath}
const fs = require("node:fs");
const stateFile = ${JSON.stringify(stateFile)};
function readState() {
  if (!fs.existsSync(stateFile)) return { calls: [], mcp: null };
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}
const args = process.argv.slice(2);
${scriptBody}
`
  );
}

export interface FakeCliResult {
  code: number;
  stdout?: string;
  stderr?: string;
}

/** Creates an in-memory SpawnFn fake for fast unit coverage of host CLI interactions. */
export function createFakeCliSpawnFn(
  handler: (cmd: string, args: string[]) => FakeCliResult
): SpawnFn {
  return (cmd, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    queueMicrotask(() => {
      const res = handler(cmd, [...args]);
      child.stdout.end(res.stdout ?? "");
      child.stderr.end(res.stderr ?? "");
      child.emit("close", res.code);
    });
    return child as unknown as ChildProcess;
  };
}

export const fakeDoctor = async (): Promise<DoctorSummaryEntry[]> => [
  {
    name: "codex",
    adapter: "codex",
    enabled: true,
    command: "codex",
    health: { status: "ready", available: true, version: "codex-cli 0.0.0-test" },
  },
];
