import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MARSHAI_VERSION = "0.4.0";

export interface ServerRuntimeInfo {
  version: string;
  entrypoint: string;
  package_root: string;
  stale: boolean;
  reason?: "entrypoint_missing" | "version_mismatch";
  disk_version?: string;
  warning?: string;
}

/** Inspects whether the currently running MCP server process still matches the installation on disk. */
export function inspectServerRuntime(options?: {
  entrypoint?: string;
  packageRoot?: string;
  version?: string;
}): ServerRuntimeInfo {
  const selfExt = path.extname(fileURLToPath(import.meta.url)) || ".js";
  const defaultEntrypoint = path.resolve(
    fileURLToPath(new URL(`./index${selfExt}`, import.meta.url))
  );
  const entrypoint = options?.entrypoint
    ? path.resolve(options.entrypoint)
    : defaultEntrypoint;
  const packageRoot = options?.packageRoot
    ? path.resolve(options.packageRoot)
    : path.resolve(path.dirname(entrypoint), "..");
  const version = options?.version ?? MARSHAI_VERSION;

  if (!fs.existsSync(entrypoint)) {
    return {
      version,
      entrypoint,
      package_root: packageRoot,
      stale: true,
      reason: "entrypoint_missing",
      warning: `Running MarshAI MCP server entrypoint no longer exists on disk (${entrypoint}). The repository may have been moved or removed. Structured output continues using the runtime schema cache, but reload/restart your MCP host to pick up the new installation.`,
    };
  }

  const pkgPath = path.join(packageRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        if (parsed.version !== version) {
          return {
            version,
            entrypoint,
            package_root: packageRoot,
            stale: true,
            reason: "version_mismatch",
            disk_version: parsed.version,
            warning: `Running MarshAI MCP server v${version} differs from installed package v${parsed.version} at ${packageRoot}. Reload/restart your MCP host to use the updated version.`,
          };
        }
      }
    } catch {
      // Ignore transient package.json read errors during upgrades.
    }
  }

  return {
    version,
    entrypoint,
    package_root: packageRoot,
    stale: false,
  };
}
