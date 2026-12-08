import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";

export const DEFAULT_STRATEGY_NAME = "edd";
export const STRATEGY_NONE = "none";
export const STRATEGY_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export interface StrategyInfo {
  name: string;
  definition_path: string | null;
  workspace_path: string | null;
  installed: boolean;
}

export type StrategySyncStatus =
  | "created"
  | "updated"
  | "unchanged"
  | "would_create"
  | "would_update"
  | "not_bundled"
  | "skipped"
  | "error";

export interface StrategySyncResult {
  name: string;
  definition_path: string | null;
  workspace_path: string | null;
  definition_status: StrategySyncStatus;
  workspace_status: StrategySyncStatus;
  message?: string;
}

/** Validates a strategy identifier, allowing "none" or slug names safe for directory paths. */
export function isValidStrategyName(name: string): boolean {
  return name === STRATEGY_NONE || STRATEGY_NAME_REGEX.test(name);
}

/** Validates and returns a strategy identifier, throwing on invalid or unsafe names. */
export function assertValidStrategyName(name: string): string {
  if (!isValidStrategyName(name)) {
    throw new Error(
      `Invalid strategy name "${name}". Use "${STRATEGY_NONE}" or lowercase alphanumeric characters with '-' or '_'.`
    );
  }
  return name;
}

/** Returns the static strategy definitions root directory under MARSHAI_HOME. */
export function getStrategiesRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "strategies");
}

/** Returns the isolated per-strategy workspaces root directory under MARSHAI_HOME. */
export function getWorkspacesRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "workspaces");
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const pending: string[] = [];
  let cur = abs;
  while (true) {
    const lstat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (lstat) {
      const base = lstat.isSymbolicLink()
        ? fs.realpathSync.native(cur)
        : fs.realpathSync.native(cur);
      return pending.length > 0 ? path.join(base, ...pending.reverse()) : base;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return abs;
    }
    pending.push(path.basename(cur));
    cur = parent;
  }
}

function assertSafeNonSymlinkPath(targetPath: string, label: string): fs.Stats | undefined {
  const lstat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (lstat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink at ${label}: ${targetPath}`);
  }
  return lstat;
}

function listMatchingSubdirs(rootDir: string): string[] {
  if (!isRealDirectory(rootDir)) {
    return [];
  }
  const names: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!STRATEGY_NAME_REGEX.test(entry.name)) {
      continue;
    }
    if (isRealDirectory(path.join(rootDir, entry.name))) {
      names.push(entry.name);
    }
  }
  return names.sort();
}

/** Lists user/installed strategy directories under MARSHAI_HOME/strategies/. */
export function listInstalledStrategies(marshaiHome = getMarshaiHome()): string[] {
  return listMatchingSubdirs(getStrategiesRoot(marshaiHome));
}

/** Lists optional bundled strategy directories packaged under <packageRoot>/strategies/. */
export function listBundledStrategies(packageRoot: string): string[] {
  return listMatchingSubdirs(path.join(path.resolve(packageRoot), "strategies"));
}

/** Resolves strategy definition and isolated workspace paths without interpreting strategy internals. */
export function resolveStrategyInfo(
  strategyName: string = DEFAULT_STRATEGY_NAME,
  marshaiHome = getMarshaiHome()
): StrategyInfo {
  const name = assertValidStrategyName(strategyName);
  if (name === STRATEGY_NONE) {
    return {
      name: STRATEGY_NONE,
      definition_path: null,
      workspace_path: null,
      installed: false,
    };
  }
  const strategiesRoot = getStrategiesRoot(marshaiHome);
  const workspacesRoot = getWorkspacesRoot(marshaiHome);
  const defPath = path.join(strategiesRoot, name);
  const wsPath = path.join(workspacesRoot, name);

  let workspaceSafe = false;
  try {
    const wsRootLstat = assertSafeNonSymlinkPath(workspacesRoot, "workspaces root");
    if (!wsRootLstat || wsRootLstat.isDirectory()) {
      const wsLstat = assertSafeNonSymlinkPath(wsPath, "strategy workspace path");
      if (!wsLstat || wsLstat.isDirectory()) {
        const canonicalStrategies = resolveCanonicalPath(strategiesRoot);
        const canonicalDef = resolveCanonicalPath(defPath);
        const canonicalWs = resolveCanonicalPath(wsPath);
        if (
          !isSameOrParentPath(canonicalStrategies, canonicalWs) &&
          !isSameOrParentPath(canonicalWs, canonicalStrategies) &&
          !isSameOrParentPath(canonicalDef, canonicalWs) &&
          !isSameOrParentPath(canonicalWs, canonicalDef)
        ) {
          workspaceSafe = true;
        }
      }
    }
  } catch {
    workspaceSafe = false;
  }

  let installed = false;
  if (isRealDirectory(strategiesRoot) && isRealDirectory(defPath)) {
    try {
      const canonicalDef = resolveCanonicalPath(defPath);
      const canonicalWsRoot = resolveCanonicalPath(workspacesRoot);
      const canonicalWs = workspaceSafe ? resolveCanonicalPath(wsPath) : null;
      if (
        !isSameOrParentPath(canonicalWsRoot, canonicalDef) &&
        !isSameOrParentPath(canonicalDef, canonicalWsRoot) &&
        (!canonicalWs ||
          (!isSameOrParentPath(canonicalWs, canonicalDef) &&
            !isSameOrParentPath(canonicalDef, canonicalWs)))
      ) {
        readDirectoryTree(defPath);
        installed = true;
      }
    } catch {
      installed = false;
    }
  }
  return {
    name,
    definition_path: defPath,
    workspace_path: workspaceSafe ? wsPath : null,
    installed,
  };
}

/** Ensures an isolated workspace directory exists for a non-"none" strategy. */
export function ensureWorkspaceDir(
  strategyName: string,
  marshaiHome = getMarshaiHome()
): { path: string | null; created: boolean } {
  const name = assertValidStrategyName(strategyName);
  if (name === STRATEGY_NONE) {
    return { path: null, created: false };
  }
  const strategiesRoot = getStrategiesRoot(marshaiHome);
  const workspacesRoot = getWorkspacesRoot(marshaiHome);
  const wsRootStat = assertSafeNonSymlinkPath(workspacesRoot, "workspaces root");
  if (wsRootStat && !wsRootStat.isDirectory()) {
    throw new Error(`Expected directory at strategy workspaces root ${workspacesRoot}`);
  }
  const defPath = path.join(strategiesRoot, name);
  const wsPath = path.join(workspacesRoot, name);
  const canonicalStrategiesRoot = resolveCanonicalPath(strategiesRoot);
  const canonicalDefPath = resolveCanonicalPath(defPath);
  const canonicalWsPath = resolveCanonicalPath(wsPath);
  if (
    isSameOrParentPath(canonicalStrategiesRoot, canonicalWsPath) ||
    isSameOrParentPath(canonicalWsPath, canonicalStrategiesRoot) ||
    isSameOrParentPath(canonicalDefPath, canonicalWsPath) ||
    isSameOrParentPath(canonicalWsPath, canonicalDefPath)
  ) {
    throw new Error(
      `Refusing strategy workspace path ${wsPath} overlapping with strategy definitions under ${strategiesRoot}`
    );
  }
  const lstat = fs.lstatSync(wsPath, { throwIfNoEntry: false });
  if (!lstat) {
    fs.mkdirSync(wsPath, { recursive: true });
    return { path: wsPath, created: true };
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error(`Expected directory at strategy workspace path ${wsPath}`);
  }
  return { path: wsPath, created: false };
}

interface TreeSnapshot {
  dirs: string[];
  files: Array<{ relPath: string; content: Buffer; mode: number }>;
}

function readDirectoryTree(rootDir: string): TreeSnapshot {
  const dirs: string[] = [];
  const files: Array<{ relPath: string; content: Buffer; mode: number }> = [];

  const walk = (absDir: string, relDir: string): void => {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const lstat = fs.lstatSync(absPath);
      if (lstat.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside strategy tree: ${absPath}`);
      }
      if (lstat.isDirectory()) {
        dirs.push(relPath);
        walk(absPath, relPath);
      } else if (lstat.isFile()) {
        files.push({
          relPath,
          content: fs.readFileSync(absPath),
          mode: lstat.mode & 0o777,
        });
      } else {
        throw new Error(`Unsupported file entry inside strategy tree: ${absPath}`);
      }
    }
  };

  walk(rootDir, "");
  return { dirs, files };
}

function treesEqual(a: TreeSnapshot, b: TreeSnapshot): boolean {
  if (a.dirs.length !== b.dirs.length || a.files.length !== b.files.length) {
    return false;
  }
  for (let i = 0; i < a.dirs.length; i += 1) {
    if (a.dirs[i] !== b.dirs[i]) {
      return false;
    }
  }
  for (let i = 0; i < a.files.length; i += 1) {
    const fa = a.files[i]!;
    const fb = b.files[i]!;
    if (fa.relPath !== fb.relPath || fa.mode !== fb.mode) {
      return false;
    }
    if (Buffer.compare(fa.content, fb.content) !== 0) {
      return false;
    }
  }
  return true;
}

function copyTreeToDir(snapshot: TreeSnapshot, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const relDir of snapshot.dirs) {
    fs.mkdirSync(path.join(targetDir, relDir), { recursive: true });
  }
  for (const file of snapshot.files) {
    const dest = path.join(targetDir, file.relPath);
    fs.writeFileSync(dest, file.content, { mode: file.mode });
    fs.chmodSync(dest, file.mode);
  }
}

function convergeDirectoryTree(
  sourceTree: TreeSnapshot,
  targetTree: TreeSnapshot,
  targetDir: string
): void {
  const targetDirsSet = new Set(targetTree.dirs);
  const targetFilesMap = new Map(targetTree.files.map((f) => [f.relPath, f]));
  const sourceDirSet = new Set(sourceTree.dirs);
  const sourceFileSet = new Set(sourceTree.files.map((f) => f.relPath));

  // 1. Remove stale files first (safe for case-only renames on case-insensitive FS and dir->file transitions).
  for (const relFile of targetFilesMap.keys()) {
    if (!sourceFileSet.has(relFile)) {
      fs.rmSync(path.join(targetDir, relFile), { force: true });
    }
  }

  // 2. Remove stale directories deepest-first before creating new directories/files.
  const staleDirs = [...targetDirsSet]
    .filter((d) => !sourceDirSet.has(d))
    .sort((a, b) => b.length - a.length);
  for (const relDir of staleDirs) {
    fs.rmSync(path.join(targetDir, relDir), { recursive: true, force: true });
  }

  // 3. Ensure every target directory exists.
  for (const relDir of sourceTree.dirs) {
    fs.mkdirSync(path.join(targetDir, relDir), { recursive: true });
  }

  // 4. Atomically replace or create each file via sibling temp file + renameSync.
  const suffixBase = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  sourceTree.files.forEach((file, idx) => {
    const dest = path.join(targetDir, file.relPath);
    const existing = targetFilesMap.get(file.relPath);
    if (
      existing &&
      existing.mode === file.mode &&
      Buffer.compare(existing.content, file.content) === 0
    ) {
      return;
    }
    const parent = path.dirname(dest);
    fs.mkdirSync(parent, { recursive: true });
    const tmpFile = path.join(parent, `.${path.basename(dest)}.tmp-${suffixBase}-${idx}`);
    try {
      fs.writeFileSync(tmpFile, file.content, { mode: file.mode });
      fs.chmodSync(tmpFile, file.mode);
      fs.renameSync(tmpFile, dest);
    } catch (err) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // Ignore temp file cleanup failure.
      }
      throw err;
    }
  });
}

function isSameOrParentPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function syncStaticDefinitionDir(params: {
  name: string;
  bundledDir: string;
  targetDefDir: string;
  strategiesRoot: string;
  canonicalPackageRoot: string;
  canonicalWorkspacesRoot: string;
  dryRun: boolean;
}): { status: StrategySyncStatus; message?: string } {
  const {
    name,
    bundledDir,
    targetDefDir,
    strategiesRoot,
    canonicalPackageRoot,
    canonicalWorkspacesRoot,
    dryRun,
  } = params;

  try {
    const rootStat = assertSafeNonSymlinkPath(strategiesRoot, "strategies root");
    if (rootStat && !rootStat.isDirectory()) {
      return {
        status: "error",
        message: `Expected directory at strategies root ${strategiesRoot}`,
      };
    }
    assertSafeNonSymlinkPath(targetDefDir, "strategy definition path");

    const canonicalTarget = resolveCanonicalPath(targetDefDir);
    if (
      isSameOrParentPath(canonicalWorkspacesRoot, canonicalTarget) ||
      isSameOrParentPath(canonicalTarget, canonicalWorkspacesRoot)
    ) {
      return {
        status: "error",
        message: `Refusing strategy definition path ${targetDefDir} overlapping with workspaces root`,
      };
    }
    if (isSameOrParentPath(canonicalTarget, canonicalPackageRoot)) {
      return {
        status: "error",
        message: `Refusing to use ${targetDefDir} because it contains the running MarshAI installation (${canonicalPackageRoot})`,
      };
    }
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const existingLstat = fs.lstatSync(targetDefDir, { throwIfNoEntry: false });
  let existingTree: TreeSnapshot | undefined;
  if (existingLstat) {
    if (existingLstat.isSymbolicLink() || !existingLstat.isDirectory()) {
      return {
        status: "error",
        message: `Refusing non-directory or symlink at strategy path ${targetDefDir}`,
      };
    }
    try {
      existingTree = readDirectoryTree(targetDefDir);
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const bundledLstat = fs.lstatSync(bundledDir, { throwIfNoEntry: false });
  if (!bundledLstat || bundledLstat.isSymbolicLink() || !bundledLstat.isDirectory()) {
    return {
      status: existingTree ? "unchanged" : "not_bundled",
    };
  }

  let sourceTree: TreeSnapshot;
  try {
    sourceTree = readDirectoryTree(bundledDir);
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (existingTree && treesEqual(sourceTree, existingTree)) {
    return { status: "unchanged" };
  }

  if (dryRun) {
    return { status: existingTree ? "would_update" : "would_create" };
  }

  try {
    fs.mkdirSync(strategiesRoot, { recursive: true });
    if (existingTree) {
      convergeDirectoryTree(sourceTree, existingTree, targetDefDir);
      return { status: "updated" };
    }

    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpNew = path.join(strategiesRoot, `.${name}.tmp-new-${suffix}`);
    try {
      copyTreeToDir(sourceTree, tmpNew);
      fs.renameSync(tmpNew, targetDefDir);
    } catch (err) {
      try {
        fs.rmSync(tmpNew, { recursive: true, force: true });
      } catch {
        // Best-effort staging cleanup.
      }
      throw err;
    }
    return { status: "created" };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Synchronizes bundled static strategy files (if present) and ensures the isolated workspace directory exists. */
export function syncStrategyFiles(options: {
  strategyName: string;
  packageRoot: string;
  marshaiHome?: string;
  dryRun?: boolean;
}): StrategySyncResult {
  if (!isValidStrategyName(options.strategyName)) {
    return {
      name: options.strategyName,
      definition_path: null,
      workspace_path: null,
      definition_status: "error",
      workspace_status: "error",
      message: `Invalid strategy name "${options.strategyName}".`,
    };
  }

  if (options.strategyName === STRATEGY_NONE) {
    return {
      name: STRATEGY_NONE,
      definition_path: null,
      workspace_path: null,
      definition_status: "skipped",
      workspace_status: "skipped",
    };
  }

  const dryRun = options.dryRun ?? false;
  const marshaiHome = options.marshaiHome ?? getMarshaiHome();
  const packageRoot = path.resolve(options.packageRoot);
  const strategiesRoot = getStrategiesRoot(marshaiHome);
  const workspacesRoot = getWorkspacesRoot(marshaiHome);
  const defPath = path.join(strategiesRoot, options.strategyName);
  const wsPath = path.join(workspacesRoot, options.strategyName);

  // Never touch existing files inside workspaces/<name>/; guard symlinks & root overlap first.
  let workspaceStatus: StrategySyncStatus = "unchanged";
  let workspaceErr: string | undefined;
  let canonicalStrategiesRoot: string;
  let canonicalWorkspacesRoot = "";
  try {
    const wsRootStat = assertSafeNonSymlinkPath(workspacesRoot, "workspaces root");
    if (wsRootStat && !wsRootStat.isDirectory()) {
      throw new Error(`Expected directory at strategy workspaces root ${workspacesRoot}`);
    }
    const wsLstat = assertSafeNonSymlinkPath(wsPath, "strategy workspace path");
    canonicalStrategiesRoot = resolveCanonicalPath(strategiesRoot);
    const canonicalDefPath = resolveCanonicalPath(defPath);
    canonicalWorkspacesRoot = resolveCanonicalPath(workspacesRoot);
    const canonicalWsPath = resolveCanonicalPath(wsPath);
    if (
      isSameOrParentPath(canonicalStrategiesRoot, canonicalWsPath) ||
      isSameOrParentPath(canonicalWsPath, canonicalStrategiesRoot) ||
      isSameOrParentPath(canonicalDefPath, canonicalWsPath) ||
      isSameOrParentPath(canonicalWsPath, canonicalDefPath)
    ) {
      throw new Error(
        `Refusing strategy workspace path ${wsPath} overlapping with strategy definitions under ${strategiesRoot}`
      );
    }
    if (!wsLstat) {
      if (dryRun) {
        workspaceStatus = "would_create";
      } else {
        fs.mkdirSync(wsPath, { recursive: true });
        workspaceStatus = "created";
      }
    } else if (!wsLstat.isDirectory()) {
      throw new Error(`Expected directory at strategy workspace path ${wsPath}`);
    }
  } catch (err) {
    workspaceStatus = "error";
    workspaceErr = err instanceof Error ? err.message : String(err);
  }

  if (workspaceStatus === "error") {
    return {
      name: options.strategyName,
      definition_path: defPath,
      workspace_path: wsPath,
      definition_status: "skipped",
      workspace_status: "error",
      message: workspaceErr,
    };
  }

  const canonicalPackageRoot = fs.existsSync(packageRoot)
    ? fs.realpathSync.native(packageRoot)
    : packageRoot;
  const defRes = syncStaticDefinitionDir({
    name: options.strategyName,
    bundledDir: path.join(packageRoot, "strategies", options.strategyName),
    targetDefDir: defPath,
    strategiesRoot,
    canonicalPackageRoot,
    canonicalWorkspacesRoot,
    dryRun,
  });

  return {
    name: options.strategyName,
    definition_path: defPath,
    workspace_path: wsPath,
    definition_status: defRes.status,
    workspace_status: workspaceStatus,
    ...(defRes.message ? { message: defRes.message } : {}),
  };
}
