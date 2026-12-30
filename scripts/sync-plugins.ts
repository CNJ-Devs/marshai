import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { compilePluginBundle, verifyPluginLink, type PluginTarget } from "endogent/plugins";

export interface PluginShellSpec {
  id: string;
  host: PluginTarget;
  dir: string;
  manifestRelPath: string;
  mcpConfigRelPath: string;
  mcpServerKey: string;
  logoRelPath?: string;
  extraVersionJsonRelPaths?: readonly string[];
  skillDirRelPath: string;
}

function pluginShell(host: PluginTarget, manifest: string, config: string): PluginShellSpec {
  const dir = `plugins/${host}`;
  return {
    id: host,
    host,
    dir,
    manifestRelPath: `${dir}/${manifest}`,
    mcpConfigRelPath: `${dir}/${config}`,
    mcpServerKey: host === "antigravity" ? "core" : "marshai",
    logoRelPath: ["antigravity", "codex", "cursor"].includes(host)
      ? `${dir}/assets/logo.svg`
      : undefined,
    extraVersionJsonRelPaths: host === "antigravity"
      ? [`${dir}/sidecars/dashboard/package.json`]
      : undefined,
    skillDirRelPath: host === "opencode" ? `${dir}/.opencode/skills/marshai` : `${dir}/skills/marshai`,
  };
}

export const PLUGIN_SHELLS: readonly PluginShellSpec[] = [
  pluginShell("antigravity", "plugin.json", "mcp_config.json"),
  pluginShell("codex", ".codex-plugin/plugin.json", ".mcp.json"),
  pluginShell("claude", ".claude-plugin/plugin.json", ".mcp.json"),
  pluginShell("opencode", "package.json", "opencode.json"),
  pluginShell("cursor", ".cursor-plugin/plugin.json", "mcp.json"),
];

export interface CompanionExtensionSpec {
  id: string;
  manifestRelPath: string;
  logoRelPath?: string;
}

export const COMPANION_EXTENSIONS: readonly CompanionExtensionSpec[] = [
  {
    id: "vscode-extension",
    manifestRelPath: "plugins/vscode-extension/package.json",
    logoRelPath: "plugins/vscode-extension/assets/logo.svg",
  },
] as const;

export interface PluginSyncIssue {
  shell: string;
  path: string;
  reason: string;
}

interface TreeScan {
  files: string[];
  dirs: string[];
  symlinks: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizePathForCompare(p: string): string {
  const resolved = fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Verifies every existing path segment from `repoRoot` down to `relPath` is non-symlink
 * and strictly contained inside `repoRoot`. Returns an error reason string or null if safe.
 */
function checkContainedNoSymlinks(repoRoot: string, relPath: string): string | null {
  const canonicalRoot = fs.realpathSync.native(repoRoot);
  const segments = relPath.split("/").filter(Boolean);
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === "." || segment === "..") {
      return `disallowed path segment "${segment}"`;
    }
    cursor = path.join(cursor, segment);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      break;
    }
    if (stat.isSymbolicLink()) {
      return `symlink disallowed at ${path.relative(canonicalRoot, cursor)}`;
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      return `expected directory at ${path.relative(canonicalRoot, cursor)}`;
    }
    const canonicalCursor = fs.realpathSync.native(cursor);
    const rel = path.relative(canonicalRoot, canonicalCursor);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return `path escapes repository root: ${relPath}`;
    }
  }
  return null;
}

function scanTree(dirPath: string, prefix = ""): TreeScan {
  const scan: TreeScan = { files: [], dirs: [], symlinks: [] };
  const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!dirStat) {
    return scan;
  }
  if (dirStat.isSymbolicLink()) {
    scan.symlinks.push(prefix || ".");
    return scan;
  }
  if (!dirStat.isDirectory()) {
    return scan;
  }

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      scan.symlinks.push(rel);
    } else if (entry.isDirectory()) {
      scan.dirs.push(rel);
      const nested = scanTree(full, rel);
      scan.files.push(...nested.files);
      scan.dirs.push(...nested.dirs);
      scan.symlinks.push(...nested.symlinks);
    } else if (entry.isFile()) {
      scan.files.push(rel);
    }
  }

  scan.files.sort();
  scan.dirs.sort();
  scan.symlinks.sort();
  return scan;
}

function readRegularJsonObject(
  repoRoot: string,
  relPath: string
): { data?: Record<string, unknown>; error?: string } {
  const containmentErr = checkContainedNoSymlinks(repoRoot, relPath);
  if (containmentErr) {
    return { error: containmentErr };
  }
  const abs = path.join(repoRoot, relPath);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat) {
    return { error: "file missing" };
  }
  if (!stat.isFile()) {
    return { error: "expected a regular file" };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(abs, "utf8"));
    if (!isPlainRecord(parsed)) {
      return { error: "expected a JSON object" };
    }
    return { data: parsed };
  } catch (err) {
    return { error: `invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
}

function readPluginMetadata(repoRoot: string) {
  const read = readRegularJsonObject(repoRoot, "package.json");
  const { name, version, description } = read.data ?? {};
  if (typeof name !== "string" || typeof version !== "string" || typeof description !== "string") {
    throw new Error(`Root package.json invalid: ${read.error ?? "expected name, version and description"}`);
  }
  return { name, version, description };
}

function compileMcpConfig(shell: PluginShellSpec, metadata: ReturnType<typeof readPluginMetadata>) {
  const env: Record<string, string> = { MARSHAI_HOST: shell.host };
  if (shell.host === "antigravity") env.MARSHAI_ANTIGRAVITY_SIDECAR = "1";
  const server = { command: "npx", args: ["-y", metadata.name], env };
  const bundle = compilePluginBundle(
    { ...metadata, mcpServers: { [shell.mcpServerKey]: server } },
    shell.host
  );
  const config = bundle.files[path.posix.relative(shell.dir, shell.mcpConfigRelPath)];
  if (!config) throw new Error(`Missing compiled MCP config for ${shell.host}`);
  return { server, config };
}

/**
 * Syncs SSOT assets (`skills/marshai/**`, `assets/icon-dark.svg`, and `package.json` version)
 * into all thin platform plugin shells under `plugins/`, enforcing symlink containment and
 * compiling each shell's MCP config. Host-specific manifest content stays hand-authored.
 * When `checkOnly` is true, returns all drift/integrity issues without modifying disk.
 */
export function syncPluginShells(
  repoRoot: string,
  options: { checkOnly?: boolean } = {}
): { issues: PluginSyncIssue[]; updatedFiles: string[] } {
  const checkOnly = Boolean(options.checkOnly);
  const issues: PluginSyncIssue[] = [];
  const updatedFiles: string[] = [];

  const metadata = readPluginMetadata(repoRoot);
  const { version } = metadata;

  const logoSourceErr = checkContainedNoSymlinks(repoRoot, "assets/icon-dark.svg");
  if (logoSourceErr) {
    throw new Error(`Unsafe SSOT logo source: ${logoSourceErr}`);
  }
  const logoSourcePath = path.join(repoRoot, "assets", "icon-dark.svg");
  const logoBytes = fs.readFileSync(logoSourcePath);

  const skillSourceErr = checkContainedNoSymlinks(repoRoot, "skills/marshai");
  if (skillSourceErr) {
    throw new Error(`Unsafe SSOT skill source: ${skillSourceErr}`);
  }
  const skillSourceDir = path.join(repoRoot, "skills", "marshai");
  const sourceScan = scanTree(skillSourceDir);
  if (sourceScan.symlinks.length > 0) {
    throw new Error(
      `Symlinks are disallowed inside SSOT skills/marshai/: ${sourceScan.symlinks.join(", ")}`
    );
  }
  const expectedSkillFiles = new Set(sourceScan.files);
  const expectedSkillDirs = new Set(sourceScan.dirs);

  for (const shell of PLUGIN_SHELLS) {
    const { server, config } = compileMcpConfig(shell, metadata);
    // 1. Validate & sync manifest version
    const manifestRead = readRegularJsonObject(repoRoot, shell.manifestRelPath);
    if (manifestRead.error || !manifestRead.data) {
      issues.push({
        shell: shell.id,
        path: shell.manifestRelPath,
        reason: `manifest error: ${manifestRead.error ?? "unreadable"}`,
      });
    } else if (manifestRead.data.version !== version) {
      if (checkOnly) {
        issues.push({
          shell: shell.id,
          path: shell.manifestRelPath,
          reason: `version mismatch: expected ${version}, found ${String(manifestRead.data.version)}`,
        });
      } else {
        manifestRead.data.version = version;
        fs.writeFileSync(
          path.join(repoRoot, shell.manifestRelPath),
          `${JSON.stringify(manifestRead.data, null, 2)}\n`,
          "utf8"
        );
        updatedFiles.push(shell.manifestRelPath);
      }
    }

    // 1b. Sync extra nested package manifests (e.g. Antigravity sidecar package.json)
    for (const extraRel of shell.extraVersionJsonRelPaths ?? []) {
      const extraRead = readRegularJsonObject(repoRoot, extraRel);
      if (extraRead.error || !extraRead.data) {
        issues.push({
          shell: shell.id,
          path: extraRel,
          reason: `nested manifest error: ${extraRead.error ?? "unreadable"}`,
        });
      } else if (extraRead.data.version !== version) {
        if (checkOnly) {
          issues.push({
            shell: shell.id,
            path: extraRel,
            reason: `version mismatch: expected ${version}, found ${String(extraRead.data.version)}`,
          });
        } else {
          extraRead.data.version = version;
          fs.writeFileSync(
            path.join(repoRoot, extraRel),
            `${JSON.stringify(extraRead.data, null, 2)}\n`,
            "utf8"
          );
          updatedFiles.push(extraRel);
        }
      }
    }

    // Missing, corrupt or symlinked files remain integrity errors even in write mode.
    const mcpRead = readRegularJsonObject(repoRoot, shell.mcpConfigRelPath);
    if (mcpRead.error || !mcpRead.data) {
      issues.push({
        shell: shell.id,
        path: shell.mcpConfigRelPath,
        reason: `MCP config error: ${mcpRead.error ?? "unreadable"}`,
      });
    } else {
      const link = verifyPluginLink({
        target: shell.host,
        configJson: JSON.stringify(mcpRead.data),
        serverName: shell.mcpServerKey,
        expectedCommand: server.command,
        expectedArgs: server.args,
        requiredEnv: server.env,
      });
      if (!link.linked || !isDeepStrictEqual(mcpRead.data, JSON.parse(config))) {
        if (checkOnly) {
          issues.push({
            shell: shell.id,
            path: shell.mcpConfigRelPath,
            reason: link.reasons.join(", ") || "MCP config drifted from compiled plugin bundle",
          });
        } else {
          fs.writeFileSync(path.join(repoRoot, shell.mcpConfigRelPath), config, "utf8");
          updatedFiles.push(shell.mcpConfigRelPath);
        }
      }
    }

    // 3. Sync brand logo asset (for shells that reference a logo)
    if (shell.logoRelPath) {
      const logoContainErr = checkContainedNoSymlinks(repoRoot, shell.logoRelPath);
      if (logoContainErr) {
        issues.push({
          shell: shell.id,
          path: shell.logoRelPath,
          reason: logoContainErr,
        });
      } else {
        const logoTargetAbs = path.join(repoRoot, shell.logoRelPath);
        const logoStat = fs.lstatSync(logoTargetAbs, { throwIfNoEntry: false });
        if (logoStat && !logoStat.isFile()) {
          issues.push({
            shell: shell.id,
            path: shell.logoRelPath,
            reason: "expected a regular file for logo",
          });
        } else {
          const existingLogo = logoStat ? fs.readFileSync(logoTargetAbs) : null;
          if (!existingLogo || !existingLogo.equals(logoBytes)) {
            if (checkOnly) {
              issues.push({
                shell: shell.id,
                path: shell.logoRelPath,
                reason: existingLogo
                  ? "logo drifted from assets/icon-dark.svg"
                  : "logo missing",
              });
            } else {
              fs.mkdirSync(path.dirname(logoTargetAbs), { recursive: true });
              fs.writeFileSync(logoTargetAbs, logoBytes);
              updatedFiles.push(shell.logoRelPath);
            }
          }
        }
      }
    }

    // 4. Sync skills/marshai/** (reject symlinks, write/update files, prune stale files & empty dirs)
    const skillDirContainErr = checkContainedNoSymlinks(repoRoot, shell.skillDirRelPath);
    if (skillDirContainErr) {
      issues.push({
        shell: shell.id,
        path: shell.skillDirRelPath,
        reason: skillDirContainErr,
      });
      continue;
    }

    const skillTargetDir = path.join(repoRoot, shell.skillDirRelPath);
    const targetDirStat = fs.lstatSync(skillTargetDir, { throwIfNoEntry: false });
    if (targetDirStat && !targetDirStat.isDirectory()) {
      issues.push({
        shell: shell.id,
        path: shell.skillDirRelPath,
        reason: "expected a directory for synced skill",
      });
      continue;
    }

    const targetScan = scanTree(skillTargetDir);
    if (targetScan.symlinks.length > 0) {
      for (const sym of targetScan.symlinks) {
        issues.push({
          shell: shell.id,
          path: `${shell.skillDirRelPath}/${sym}`,
          reason: "symlink disallowed inside synced skill directory",
        });
      }
      continue;
    }

    for (const rel of sourceScan.files) {
      const displayRel = `${shell.skillDirRelPath}/${rel}`;
      const dstContainErr = checkContainedNoSymlinks(repoRoot, displayRel);
      if (dstContainErr) {
        issues.push({ shell: shell.id, path: displayRel, reason: dstContainErr });
        continue;
      }
      const srcAbs = path.join(skillSourceDir, rel);
      const dstAbs = path.join(skillTargetDir, rel);
      const dstStat = fs.lstatSync(dstAbs, { throwIfNoEntry: false });
      if (dstStat && !dstStat.isFile()) {
        issues.push({ shell: shell.id, path: displayRel, reason: "expected a regular file" });
        continue;
      }
      const srcBuf = fs.readFileSync(srcAbs);
      const dstBuf = dstStat ? fs.readFileSync(dstAbs) : null;
      if (!dstBuf || !dstBuf.equals(srcBuf)) {
        if (checkOnly) {
          issues.push({
            shell: shell.id,
            path: displayRel,
            reason: dstBuf ? `drifted from skills/marshai/${rel}` : "missing synced skill file",
          });
        } else {
          fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
          fs.writeFileSync(dstAbs, srcBuf);
          updatedFiles.push(displayRel);
        }
      }
    }

    // Prune stale extra files
    for (const rel of targetScan.files) {
      if (!expectedSkillFiles.has(rel)) {
        const displayRel = `${shell.skillDirRelPath}/${rel}`;
        if (checkOnly) {
          issues.push({
            shell: shell.id,
            path: displayRel,
            reason: "stale extra file not present in root skills/marshai/",
          });
        } else {
          fs.rmSync(path.join(skillTargetDir, rel), { force: true });
          updatedFiles.push(`removed:${displayRel}`);
        }
      }
    }

    // Prune stale / empty extra directories (deepest-first)
    const extraDirs = targetScan.dirs
      .filter((rel) => !expectedSkillDirs.has(rel))
      .sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
    for (const rel of extraDirs) {
      const displayRel = `${shell.skillDirRelPath}/${rel}`;
      if (checkOnly) {
        issues.push({
          shell: shell.id,
          path: displayRel,
          reason: "stale extra directory not present in root skills/marshai/",
        });
      } else {
        fs.rmSync(path.join(skillTargetDir, rel), { recursive: true, force: true });
        updatedFiles.push(`removed-dir:${displayRel}`);
      }
    }
  }

  // Sync companion IDE extension shells (version + brand icon)
  for (const ext of COMPANION_EXTENSIONS) {
    const manifestRead = readRegularJsonObject(repoRoot, ext.manifestRelPath);
    if (manifestRead.error || !manifestRead.data) {
      issues.push({
        shell: ext.id,
        path: ext.manifestRelPath,
        reason: `manifest error: ${manifestRead.error ?? "unreadable"}`,
      });
    } else if (manifestRead.data.version !== version) {
      if (checkOnly) {
        issues.push({
          shell: ext.id,
          path: ext.manifestRelPath,
          reason: `version mismatch: expected ${version}, found ${String(manifestRead.data.version)}`,
        });
      } else {
        manifestRead.data.version = version;
        fs.writeFileSync(
          path.join(repoRoot, ext.manifestRelPath),
          `${JSON.stringify(manifestRead.data, null, 2)}\n`,
          "utf8"
        );
        updatedFiles.push(ext.manifestRelPath);
      }
    }

    if (ext.logoRelPath) {
      const logoContainErr = checkContainedNoSymlinks(repoRoot, ext.logoRelPath);
      if (logoContainErr) {
        issues.push({ shell: ext.id, path: ext.logoRelPath, reason: logoContainErr });
      } else {
        const logoTargetAbs = path.join(repoRoot, ext.logoRelPath);
        const logoStat = fs.lstatSync(logoTargetAbs, { throwIfNoEntry: false });
        if (logoStat && !logoStat.isFile()) {
          issues.push({
            shell: ext.id,
            path: ext.logoRelPath,
            reason: "expected a regular file for logo",
          });
        } else {
          const existingLogo = logoStat ? fs.readFileSync(logoTargetAbs) : null;
          if (!existingLogo || !existingLogo.equals(logoBytes)) {
            if (checkOnly) {
              issues.push({
                shell: ext.id,
                path: ext.logoRelPath,
                reason: existingLogo
                  ? "logo drifted from assets/icon-dark.svg"
                  : "logo missing",
              });
            } else {
              fs.mkdirSync(path.dirname(logoTargetAbs), { recursive: true });
              fs.writeFileSync(logoTargetAbs, logoBytes);
              updatedFiles.push(ext.logoRelPath);
            }
          }
        }
      }
    }
  }

  return { issues, updatedFiles };
}

export function parseSyncCliArgs(argv: readonly string[]): {
  checkOnly: boolean;
  error?: string;
} {
  let checkOnly = false;
  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--check") {
      checkOnly = true;
      continue;
    }
    return {
      checkOnly: false,
      error: `Unknown argument "${arg}". Usage: pnpm sync:plugins [-- --check]`,
    };
  }
  return { checkOnly };
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return normalizePathForCompare(entry) === normalizePathForCompare(fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  const parsedArgs = parseSyncCliArgs(process.argv.slice(2));
  if (parsedArgs.error) {
    console.error(`[sync:plugins] ${parsedArgs.error}`);
    process.exitCode = 1;
  } else {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const result = syncPluginShells(repoRoot, { checkOnly: parsedArgs.checkOnly });
    if (result.issues.length > 0) {
      for (const issue of result.issues) {
        console.error(`[sync:plugins] ERROR (${issue.shell}) ${issue.path}: ${issue.reason}`);
      }
      console.error(
        parsedArgs.checkOnly
          ? `[sync:plugins] Found ${result.issues.length} issue(s). Run \`pnpm sync:plugins\` or fix invalid shell files.`
          : `[sync:plugins] Sync completed with ${result.issues.length} unresolved integrity issue(s).`
      );
      process.exitCode = 1;
    } else if (parsedArgs.checkOnly) {
      console.log(
        `[sync:plugins] PASS (${PLUGIN_SHELLS.length} platform plugin shells + ${COMPANION_EXTENSIONS.length} companion extension(s) in sync)`
      );
    } else {
      console.log(
        `[sync:plugins] Synced ${PLUGIN_SHELLS.length} platform plugin shells + ${COMPANION_EXTENSIONS.length} companion extension(s) (${result.updatedFiles.length} file update(s))`
      );
    }
  }
}
