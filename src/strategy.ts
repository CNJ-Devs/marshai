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

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function listMatchingSubdirs(rootDir: string): string[] {
  if (!isExistingDirectory(rootDir)) {
    return [];
  }
  const names: string[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!STRATEGY_NAME_REGEX.test(entry.name)) {
      continue;
    }
    if (isExistingDirectory(path.join(rootDir, entry.name))) {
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
  const defPath = path.join(getStrategiesRoot(marshaiHome), name);
  const wsPath = path.join(getWorkspacesRoot(marshaiHome), name);
  return {
    name,
    definition_path: defPath,
    workspace_path: wsPath,
    installed: isExistingDirectory(defPath),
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
  const wsPath = path.join(getWorkspacesRoot(marshaiHome), name);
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
    if (fa.relPath !== fb.relPath) {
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
  dryRun: boolean;
}): { status: StrategySyncStatus; message?: string } {
  const {
    name,
    bundledDir,
    targetDefDir,
    strategiesRoot,
    canonicalPackageRoot,
    dryRun,
  } = params;

  const bundledLstat = fs.lstatSync(bundledDir, { throwIfNoEntry: false });
  if (!bundledLstat || bundledLstat.isSymbolicLink() || !bundledLstat.isDirectory()) {
    return {
      status: isExistingDirectory(targetDefDir) ? "unchanged" : "not_bundled",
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

  const existingLstat = fs.lstatSync(targetDefDir, { throwIfNoEntry: false });
  if (existingLstat) {
    if (existingLstat.isSymbolicLink() || !existingLstat.isDirectory()) {
      return {
        status: "error",
        message: `Refusing non-directory or symlink at strategy path ${targetDefDir}`,
      };
    }
    const canonicalTarget = fs.realpathSync.native(targetDefDir);
    if (isSameOrParentPath(canonicalTarget, canonicalPackageRoot)) {
      return {
        status: "error",
        message: `Refusing to replace ${targetDefDir} because it contains the running MarshAI installation (${canonicalPackageRoot})`,
      };
    }
    try {
      const targetTree = readDirectoryTree(targetDefDir);
      if (treesEqual(sourceTree, targetTree)) {
        return { status: "unchanged" };
      }
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (dryRun) {
    return { status: existingLstat ? "would_update" : "would_create" };
  }

  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpNew = path.join(strategiesRoot, `.${name}.tmp-new-${suffix}`);
  const tmpOld = path.join(strategiesRoot, `.${name}.tmp-old-${suffix}`);

  try {
    fs.mkdirSync(strategiesRoot, { recursive: true });
    copyTreeToDir(sourceTree, tmpNew);

    if (existingLstat) {
      fs.renameSync(targetDefDir, tmpOld);
      try {
        fs.renameSync(tmpNew, targetDefDir);
      } catch (err) {
        try {
          fs.renameSync(tmpOld, targetDefDir);
        } catch {
          // Best-effort rollback if target rename fails.
        }
        throw err;
      }
      fs.rmSync(tmpOld, { recursive: true, force: true });
      return { status: "updated" };
    }

    fs.renameSync(tmpNew, targetDefDir);
    return { status: "created" };
  } catch (err) {
    try {
      fs.rmSync(tmpNew, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup.
    }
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
  const defPath = path.join(strategiesRoot, options.strategyName);
  const wsPath = path.join(getWorkspacesRoot(marshaiHome), options.strategyName);

  // Never touch existing files inside workspaces/<name>/.
  let workspaceStatus: StrategySyncStatus = "unchanged";
  let workspaceErr: string | undefined;
  const wsLstat = fs.lstatSync(wsPath, { throwIfNoEntry: false });
  if (!wsLstat) {
    if (dryRun) {
      workspaceStatus = "would_create";
    } else {
      try {
        fs.mkdirSync(wsPath, { recursive: true });
        workspaceStatus = "created";
      } catch (err) {
        workspaceStatus = "error";
        workspaceErr = err instanceof Error ? err.message : String(err);
      }
    }
  } else if (wsLstat.isSymbolicLink() || !wsLstat.isDirectory()) {
    workspaceStatus = "error";
    workspaceErr = `Expected directory at strategy workspace path ${wsPath}`;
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
