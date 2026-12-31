import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { TaskRecord } from "./types.js";
import { acquireTrustStoreLock, type WorktreeLease } from "./worktree-lease.js";
import { canonicalWorktreePath, stripGitLocationEnv } from "./worktree-paths.js";

const SETUP_FILE = ".marshai/setup.json";
const TRUST_FILE = "trusted-setups.json";
const Env = z.record(z.string().regex(/^[^=\0]+$/), z.string());
const Command = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().min(1).optional(),
  env: Env.optional(),
}).strict();
const Setup = z.object({
  copy: z.array(z.string().min(1)).default([]),
  setup: z.array(z.union([z.string().min(1), Command])).default([]),
  env: Env.optional(),
  basePort: z.number().finite().int().min(1024).max(60000).default(3100),
}).strict();
const TrustStore = z.record(z.string(), z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  approvedAt: z.string().datetime(),
  referencedFiles: z.array(z.string()),
}).strict());

function relativeName(name: string): string {
  const parts = name.split("/");
  if (!name || name.includes("\0") || name.includes("\\") || path.win32.isAbsolute(name) ||
      /^[a-z]:/i.test(name) || parts.some(p => p === ".." || p.toLowerCase() === ".git")) {
    throw new Error(`Unsafe repository path: ${JSON.stringify(name)}`);
  }
  return parts.filter(p => p && p !== ".").join("/");
}

// Checking only the final realpath would allow an intermediate symlink back into the tree.
function checkedPath(root: string, name: string) {
  let file = root;
  let stat = fs.lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync.native(root) !== root) throw new Error("Unsafe root directory.");
  const rel = relativeName(name);
  for (const part of rel ? rel.split("/") : []) {
    file = path.join(file, part);
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!entry) return undefined;
    if ((!entry.isFile() && !entry.isDirectory()) || fs.realpathSync.native(file) !== file) {
      throw new Error(`Refusing symlink or unsafe file: ${rel}`);
    }
    stat = entry;
  }
  return { file, stat };
}

const COPY_BUFFER_BYTES = 256 * 1024;
const DARWIN_CLONEFILE_MIN_BYTES = 512 * 1024;
const DARWIN_CLONEFILE_TIMEOUT_MS = 10_000;
const FICLONE_FLAGS = fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL;
const FICLONE_GLOBAL_BREAK_ERRORS = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);
const DARWIN_CLONE_TRIGGERS = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

export interface CopyEntryState {
  ficloneSupported: boolean;
  darwinCloneEligible: boolean;
  darwinCloneSupported: boolean;
  exdevPairs: Set<string>;
  umask?: number;
  copyBuffer?: Buffer;
}

export interface CopyEntryOptions {
  platform?: NodeJS.Platform;
  darwinCloneMinBytes?: number;
  copyFileSync?: (src: string, dest: string, mode?: number) => void;
  darwinCloneFile?: (src: string, dest: string) => boolean;
  spawnSync?: typeof spawnSync;
}

interface PathSegmentSnapshot {
  file: string;
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  isDir: boolean;
}

export function createCopyEntryState(): CopyEntryState {
  return {
    ficloneSupported: true,
    darwinCloneEligible: false,
    darwinCloneSupported: true,
    exdevPairs: new Set<string>(),
  };
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function cachedUmask(state: CopyEntryState): number {
  return (state.umask ??= typeof process.umask === "function" ? process.umask() : 0);
}

function cleanupTemp(target: string, temporaryName: string, temp: string): void {
  const parentDir = path.posix.dirname(temporaryName);
  if (!checkedPath(target, parentDir)) return;
  const stat = fs.lstatSync(temp, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) fs.unlinkSync(temp);
}

function runDarwinCloneFile(
  src: string,
  dest: string,
  spawnImpl: typeof spawnSync = spawnSync
): boolean {
  const result = spawnImpl("/bin/cp", ["-c", "-P", "-n", "--", src, dest], {
    stdio: "ignore",
    timeout: DARWIN_CLONEFILE_TIMEOUT_MS,
  });
  return !result.error && result.status === 0;
}

// Kernel ctimeNs on ancestor directories and the leaf cannot be backdated by unprivileged callers,
// so snapshotting every path segment defeats swap-and-restore races around pathname-based clones.
function snapshotPathSegments(root: string, rel: string): PathSegmentSnapshot[] | undefined {
  let file = root;
  const rootStat = fs.lstatSync(root, { bigint: true });
  if (!rootStat.isDirectory() || fs.realpathSync.native(root) !== root) {
    throw new Error("Unsafe root directory.");
  }
  const segments: PathSegmentSnapshot[] = [{
    file,
    dev: rootStat.dev,
    ino: rootStat.ino,
    ctimeNs: rootStat.ctimeNs,
    isDir: true,
  }];
  for (const part of rel ? rel.split("/") : []) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(`Refusing symlink or unsafe file: ${rel}`);
    }
    let real: string;
    try {
      real = fs.realpathSync.native(file);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return undefined;
      throw err;
    }
    if (real !== file) {
      throw new Error(`Refusing symlink or unsafe file: ${rel}`);
    }
    segments.push({
      file,
      dev: stat.dev,
      ino: stat.ino,
      ctimeNs: stat.ctimeNs,
      isDir: stat.isDirectory(),
    });
  }
  return segments;
}

function snapshotsMatch(before: PathSegmentSnapshot[], after: PathSegmentSnapshot[]): boolean {
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i]!;
    const b = after[i]!;
    if (a.file !== b.file || a.dev !== b.dev || a.ino !== b.ino ||
        a.ctimeNs !== b.ctimeNs || a.isDir !== b.isDir) {
      return false;
    }
  }
  return true;
}

function adjustClonedMode(
  temp: string,
  rel: string,
  tempBig: fs.BigIntStats,
  expectedMode: number
): boolean {
  if ((Number(tempBig.mode) & 0o7777) === expectedMode) return true;
  // Use O_NOFOLLOW + fchmodSync instead of pathname chmodSync to avoid symlink races.
  let fd: number;
  try {
    fd = fs.openSync(temp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ELOOP") throw new Error(`Refusing symlink or unsafe file: ${rel}`);
    if (code === "EACCES" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") return true;
    return false;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== tempBig.dev || st.ino !== tempBig.ino) return false;
    try {
      fs.fchmodSync(fd, expectedMode);
    } catch (err) {
      const code = errorCode(err);
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") return false;
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

function verifyClonedFile(
  source: string,
  rel: string,
  sourceStatBig: fs.BigIntStats,
  fd: number,
  target: string,
  temporaryName: string,
  temp: string,
  state: CopyEntryState,
  beforeSegments?: PathSegmentSnapshot[]
): boolean {
  const afterSegments = beforeSegments ? snapshotPathSegments(source, rel) : undefined;
  if (!beforeSegments) checkedPath(source, rel);
  const tempEntry = checkedPath(target, temporaryName);

  if (beforeSegments && (!afterSegments || !snapshotsMatch(beforeSegments, afterSegments))) {
    return false;
  }
  const afterFd = fs.fstatSync(fd, { bigint: true });
  if (!afterFd.isFile() || afterFd.dev !== sourceStatBig.dev ||
      afterFd.ino !== sourceStatBig.ino || afterFd.size !== sourceStatBig.size ||
      afterFd.ctimeNs !== sourceStatBig.ctimeNs) {
    return false;
  }
  if (!tempEntry) return false;
  const tempBig = tempEntry.stat;
  if (!tempBig.isFile() || tempBig.nlink !== 1n ||
      tempBig.size !== sourceStatBig.size ||
      (tempBig.dev === sourceStatBig.dev && tempBig.ino === sourceStatBig.ino)) {
    return false;
  }
  const expectedMode = (Number(sourceStatBig.mode) & 0o777) & ~cachedUmask(state);
  return adjustClonedMode(temp, rel, tempBig, expectedMode);
}

function copyFromFd(fd: number, temp: string, mode: number, state: CopyEntryState): void {
  const output = fs.openSync(temp, "wx", mode);
  try {
    const buffer = (state.copyBuffer ??= Buffer.allocUnsafe(COPY_BUFFER_BYTES));
    let count: number;
    while ((count = fs.readSync(fd, buffer)) > 0) {
      fs.writeFileSync(output, buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(output);
  }
}

function withFile<T>(
  root: string,
  name: string,
  read: (fd: number, stat: fs.BigIntStats, file: string) => T
): T | undefined {
  const entry = checkedPath(root, name);
  if (!entry) return undefined;
  if (!entry.stat.isFile()) throw new Error(`Expected regular file: ${name}`);
  const fd = fs.openSync(entry.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== entry.stat.dev || stat.ino !== entry.stat.ino) {
      throw new Error(`File changed during read: ${name}`);
    }
    return read(fd, stat, entry.file);
  } finally {
    fs.closeSync(fd);
  }
}

function readFile(root: string, name: string) {
  return withFile(root, name, fd => fs.readFileSync(fd));
}

export function copyEntry(
  source: string,
  target: string,
  name: string,
  state: CopyEntryState = createCopyEntryState(),
  options: CopyEntryOptions = {}
): void {
  const rel = relativeName(name);
  if (!rel) throw new Error("Refusing to copy the repository root.");
  const entry = checkedPath(source, rel);
  if (!entry) return;
  if (entry.file === target || target.startsWith(entry.file + path.sep)) {
    throw new Error("Refusing to recursively copy the destination worktree.");
  }
  const dest = path.join(target, rel);
  checkedPath(target, rel);
  if (entry.stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const child of fs.readdirSync(entry.file)) copyEntry(source, target, `${rel}/${child}`, state, options);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  checkedPath(target, rel);
  const destParent = checkedPath(target, path.posix.dirname(rel));
  if (!destParent?.stat.isDirectory()) throw new Error(`Invalid copy destination: ${rel}`);
  const destParentBig = destParent.stat;
  // Replace the directory entry so a pre-existing hard link cannot redirect the write.
  const temporaryName = path.posix.join(path.posix.dirname(rel), `.${randomUUID()}.tmp`);
  const temp = path.join(target, temporaryName);
  const platform = options.platform ?? process.platform;
  const darwinCloneMinBytes = options.darwinCloneMinBytes ?? DARWIN_CLONEFILE_MIN_BYTES;
  const copyFile = options.copyFileSync ?? fs.copyFileSync;
  const darwinClone = options.darwinCloneFile ?? ((src: string, dst: string) => runDarwinCloneFile(src, dst, options.spawnSync));
  try {
    const copied = withFile(source, rel, (fd, sourceStatBig, sourceFile) => {
      // Keep the O_NOFOLLOW fd open to pin the source inode and fall back cleanly to copyFromFd on any mismatch.
      const devicePairKey = `${sourceStatBig.dev}:${destParentBig.dev}`;
      let ficloneAttemptedAndSucceeded = false;
      if (state.ficloneSupported && !state.exdevPairs.has(devicePairKey)) {
        const cloneViaFd = platform === "linux";
        const beforeSegments = cloneViaFd ? undefined : snapshotPathSegments(source, rel);
        const leaf = beforeSegments?.at(-1);
        const canClone = cloneViaFd || (
          leaf !== undefined && !leaf.isDir &&
          leaf.dev === sourceStatBig.dev && leaf.ino === sourceStatBig.ino &&
          leaf.ctimeNs === sourceStatBig.ctimeNs
        );
        if (canClone) {
          try {
            // On Linux, /proc/self/fd/<fd> clones directly from the pinned fd without re-opening a pathname.
            // Force CoW-only so libuv never silently falls back to a path-based copy that could follow a symlink.
            copyFile(cloneViaFd ? `/proc/self/fd/${fd}` : sourceFile, temp, FICLONE_FLAGS);
            ficloneAttemptedAndSucceeded = true;
          } catch (err) {
            cleanupTemp(target, temporaryName, temp);
            const code = errorCode(err);
            if (code && FICLONE_GLOBAL_BREAK_ERRORS.has(code)) {
              state.ficloneSupported = false;
              if (DARWIN_CLONE_TRIGGERS.has(code)) state.darwinCloneEligible = true;
            } else if (code === "EXDEV") {
              state.exdevPairs.add(devicePairKey);
            }
          }
          if (ficloneAttemptedAndSucceeded) {
            if (verifyClonedFile(source, rel, sourceStatBig, fd, target, temporaryName, temp, state, beforeSegments)) {
              return true;
            }
            cleanupTemp(target, temporaryName, temp);
          }
        }
      }

      if (!ficloneAttemptedAndSucceeded && platform === "darwin" && !state.ficloneSupported &&
          state.darwinCloneEligible && state.darwinCloneSupported &&
          !state.exdevPairs.has(devicePairKey) &&
          sourceStatBig.dev === destParentBig.dev &&
          sourceStatBig.size >= BigInt(darwinCloneMinBytes)) {
        // libuv omits macOS clonefile(2) (returning ENOSYS for FICLONE_FORCE); use /bin/cp -c -P -n for large same-device files.
        const beforeSegments = snapshotPathSegments(source, rel);
        const leaf = beforeSegments?.at(-1);
        if (beforeSegments && leaf && !leaf.isDir &&
            leaf.dev === sourceStatBig.dev && leaf.ino === sourceStatBig.ino &&
            leaf.ctimeNs === sourceStatBig.ctimeNs &&
            !fs.lstatSync(temp, { throwIfNoEntry: false })) {
          let ok = false;
          try {
            ok = darwinClone(sourceFile, temp);
          } catch {
            ok = false;
          }
          if (ok) {
            if (verifyClonedFile(source, rel, sourceStatBig, fd, target, temporaryName, temp, state, beforeSegments)) {
              return true;
            }
            cleanupTemp(target, temporaryName, temp);
          } else {
            cleanupTemp(target, temporaryName, temp);
            state.darwinCloneSupported = false;
          }
        }
      }

      copyFromFd(fd, temp, Number(sourceStatBig.mode) & 0o777, state);
      return true;
    });
    if (!copied) throw new Error(`Missing copy source: ${rel}`);
    checkedPath(target, rel);
    fs.renameSync(temp, dest);
  } finally {
    cleanupTemp(target, temporaryName, temp);
  }
}

// Parse once for both hashing and spawn. No shell expansion can change the approved argv.
function parseCommand(line: string): z.infer<typeof Command> {
  const words: string[] = [];
  const token = /\s+|(?:[^\s"'\\;&|<>`$*?()]+|"[^"]*"|'[^']*')+/gy;
  for (let i = 0; i < line.length;) {
    const match = token.exec(line);
    if (!match) throw new Error("Use structured setup arguments for shell metacharacters.");
    i = token.lastIndex;
    if (match[0].trim()) words.push(match[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));
  }
  return Command.parse({ command: words[0], args: words.slice(1) });
}

function digest(root: string, raw: Buffer, commands: z.infer<typeof Command>[]) {
  const files = new Set<string>();
  for (const { command, cwd = ".", args = [] } of commands) {
    const dir = relativeName(cwd);
    checkedPath(root, cwd);
    // Shell program text can resolve paths after approval. Require a literal script argument instead.
    if (/^(?:ba|da|k|z)?sh$/.test(path.basename(command)) && args.some(arg => /^-[a-z]*c/.test(arg))) {
      throw new Error("Use a repository script instead of an inline shell program.");
    }
    for (const [index, arg] of [command, ...args].entries()) {
      if (!arg || (index === 0 && arg === process.execPath)) continue;
      const value = arg.replace(/^--?[^=]+=/, "");
      const literals = [...value.matchAll(/(["'])([^"'\n]+)\1/g)].map(match => match[2]);
      for (const candidate of [value, ...literals]) {
        if (!candidate) continue;
        const name = relativeName(candidate);
        if (!name) continue;
        const rel = dir ? `${dir}/${name}` : name;
        if (checkedPath(root, rel)?.stat.isFile()) files.add(rel);
      }
    }
  }
  const referencedFiles = [...files].sort();
  const hash = createHash("sha256");
  // Length framing separates arbitrary raw bytes from the next path or file.
  const append = (bytes: Buffer) => hash.update(String(bytes.length)).update(":").update(bytes);
  append(raw);
  for (const rel of referencedFiles) {
    append(Buffer.from(rel));
    const bytes = readFile(root, rel);
    if (!bytes) throw new Error(`Missing setup input: ${rel}`);
    append(bytes);
  }
  return { referencedFiles, sha256: hash.digest("hex") };
}

export function inspectSetup(repoRoot: string) {
  const raw = readFile(repoRoot, SETUP_FILE);
  if (!raw) return undefined;
  const config = Setup.parse(JSON.parse(raw.toString("utf8")));
  for (const name of config.copy) checkedPath(repoRoot, name);
  const commands = config.setup.map(item => typeof item === "string" ? parseCommand(item) : item);
  return { raw, config, commands, ...digest(repoRoot, raw, commands) };
}

function trustHome(home: string): string | undefined {
  const stat = fs.lstatSync(path.resolve(home), { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw new Error("Refusing symlink or non-directory MARSHAI_HOME.");
  return fs.realpathSync.native(home);
}

function readTrust(home: string): z.infer<typeof TrustStore> {
  const root = trustHome(home);
  if (!root) return {};
  const entry = checkedPath(root, TRUST_FILE);
  if (!entry) return {};
  if (entry.stat.nlink !== 1n) throw new Error("Unsafe setup trust store.");
  return TrustStore.parse(JSON.parse(readFile(root, TRUST_FILE)!.toString("utf8")));
}

export function isSetupTrusted(home: string, repoRoot: string, sha256: string): boolean {
  return readTrust(home)[repoRoot]?.sha256 === sha256;
}

export function updateSetupTrust(home: string, repoRoot: string, approval?: { sha256: string; referencedFiles: string[] }) {
  if (!trustHome(home)) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const root = trustHome(home)!;
  const lock = acquireTrustStoreLock(root);
  const temp = path.join(root, `.${randomUUID()}.tmp`);
  try {
    const records = readTrust(root);
    if (approval) {
      const { sha256, referencedFiles } = approval;
      records[repoRoot] = { sha256, referencedFiles, approvedAt: new Date().toISOString() };
    } else {
      delete records[repoRoot];
    }
    fs.writeFileSync(temp, JSON.stringify(records, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, path.join(root, TRUST_FILE));
  } finally {
    try { fs.rmSync(temp, { force: true }); } finally { lock.release(); }
  }
}

export function slotEnvironment(lease: WorktreeLease, taskId: string, port?: string, basePort = 3100) {
  if (lease.slot === undefined) throw new Error("Missing managed worktree slot.");
  return {
    MARSHAI_SLOT: String(lease.slot),
    MARSHAI_WORKTREE_ID: taskId,
    PORT: port ?? String(basePort + lease.slot * 10),
  };
}

async function runCommand(
  step: z.infer<typeof Command>,
  root: string,
  env: NodeJS.ProcessEnv,
  lease: WorktreeLease,
  signal?: AbortSignal
) {
  if (signal?.aborted) {
    throw new Error("Worktree setup aborted.");
  }
  const cwd = checkedPath(root, step.cwd ?? ".");
  if (!cwd?.stat.isDirectory()) throw new Error("Invalid worktree setup cwd.");
  await new Promise<void>((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(step.command, step.args ?? [], {
      cwd: cwd.file, stdio: "ignore", env: stripGitLocationEnv(env), detached,
    });
    let settled = false;
    let aborted = false;
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(detached ? -child.pid : child.pid, "SIGKILL"); } catch { /* Already exited. */ }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(kill, 60_000);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("spawn", () => { if (aborted) kill(); });
    child.once("error", () => finish(new Error(aborted ? "Worktree setup aborted." : "Could not start setup command.")));
    child.once("close", (code, sig) => {
      if (aborted) finish(new Error("Worktree setup aborted."));
      else if (code === 0) finish();
      else finish(new Error(`Worktree setup failed (${sig ?? code}).`));
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      if (child.pid) lease.trackChild(child.pid);
    } catch (err) {
      kill();
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function warmUpWorktree(
  repo: string, lease: WorktreeLease, home: string, taskId: string, caller: NodeJS.ProcessEnv, signal?: AbortSignal
): Promise<{
  defaults?: Record<string, string>;
  dynamic: ReturnType<typeof slotEnvironment>;
  setup?: TaskRecord["worktreeSetup"];
}> {
  if (signal?.aborted) {
    throw new Error("Worktree setup aborted.");
  }
  lease.assertHeld();
  const target = canonicalWorktreePath(lease.worktreePath, home);
  const copyState = createCopyEntryState();
  const includes = readFile(repo, ".worktreeinclude")?.toString("utf8").split(/\r?\n/) ?? [];
  for (const line of includes) {
    const name = line.trim();
    if (name && !name.startsWith("#")) copyEntry(repo, target, name, copyState);
  }
  const fallback = slotEnvironment(lease, taskId, caller.PORT);
  const untrusted = {
    dynamic: fallback,
    setup: {
      status: "untrusted" as const,
      warning: `Skipped untrusted worktree setup. Review the files and run marshai trust '${repo.replaceAll("'", "'\\''")}'.`,
    },
  };
  let plan: ReturnType<typeof inspectSetup>;
  try {
    plan = inspectSetup(repo);
    if (!plan) return checkedPath(target, SETUP_FILE) ? untrusted : { dynamic: fallback };
    if (!isSetupTrusted(home, repo, plan.sha256)) return untrusted;
  } catch {
    return untrusted;
  }

  for (const name of plan.config.copy) copyEntry(repo, target, name, copyState);
  const dynamic = slotEnvironment(lease, taskId, caller.PORT, plan.config.basePort);
  const env = { ...plan.config.env, ...caller, ...dynamic };
  // A different base ref or an earlier setup command can change the bytes about to execute.
  for (const step of plan.commands) {
    if (signal?.aborted) {
      throw new Error("Worktree setup aborted.");
    }
    lease.assertHeld();
    const raw = readFile(target, SETUP_FILE) ?? plan.raw;
    if (digest(target, raw, plan.commands).sha256 !== plan.sha256 ||
        inspectSetup(repo)?.sha256 !== plan.sha256 || !isSetupTrusted(home, repo, plan.sha256)) {
      return untrusted;
    }
    await runCommand(step, target, { ...env, ...step.env, ...dynamic }, lease, signal);
  }
  return { defaults: plan.config.env, dynamic, setup: { status: "completed" } };
}
