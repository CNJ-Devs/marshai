/**
 * OpenAI Codex lifecycle hook wrapper (`UserPromptSubmit` / `Stop`) for MarshAI.
 * Short-circuits unsupported events and recursive `stop_hook_active` calls BEFORE importing
 * heavy modules (<1ms), enforces bounded stdin reads with timeout, validates MarshAI package
 * root & non-symlink intermediate directories before dynamic import, and strictly fails open with `{}`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_STDIN_BYTES = 256 * 1024;
const STDIN_TIMEOUT_MS = 1_500;

function isRegularNonSymlinkFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function isRegularNonSymlinkDir(dirPath) {
  try {
    const stat = fs.lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

function isPathInsideDir(rootDir, candidate) {
  const rel = path.relative(rootDir, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function validateMarshaiPackageRoot(candidateRoot) {
  if (typeof candidateRoot !== "string" || !candidateRoot || candidateRoot.includes("\0")) {
    return null;
  }
  if (!path.isAbsolute(candidateRoot)) {
    return null;
  }
  try {
    // Normalize trailing separators so lstatSync does not traverse a trailing-slash symlink.
    const normalizedRoot = path.resolve(candidateRoot);
    if (!isRegularNonSymlinkDir(normalizedRoot)) return null;
    const pkgPath = path.join(normalizedRoot, "package.json");
    if (!isRegularNonSymlinkFile(pkgPath)) return null;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg?.name === "marshai" ? normalizedRoot : null;
  } catch {
    return null;
  }
}

function readPluginRuntimeConfig() {
  try {
    const runtimePath = path.resolve(__dirname, "..", "runtime.json");
    if (!isRegularNonSymlinkFile(runtimePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      packageRoot:
        typeof parsed.packageRoot === "string" && parsed.packageRoot.trim()
          ? parsed.packageRoot.trim()
          : undefined,
      marshaiHome:
        typeof parsed.marshaiHome === "string" && parsed.marshaiHome.trim()
          ? parsed.marshaiHome.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}

function resolveHooksModule(runtimeCfg) {
  const roots = [];
  if (process.env.MARSHAI_PACKAGE_ROOT?.trim()) {
    roots.push(process.env.MARSHAI_PACKAGE_ROOT.trim());
  }
  if (runtimeCfg?.packageRoot) {
    roots.push(runtimeCfg.packageRoot);
  }
  roots.push(path.resolve(__dirname, "..", "..", ".."));

  for (const rawRoot of roots) {
    const root = validateMarshaiPackageRoot(rawRoot);
    if (!root) continue;
    const distDir = path.join(root, "dist");
    const hostsDir = path.join(distDir, "hosts");
    const candidate = path.join(hostsDir, "hooks.js");
    if (
      !isRegularNonSymlinkDir(distDir) ||
      !isRegularNonSymlinkDir(hostsDir) ||
      !isRegularNonSymlinkFile(candidate)
    ) {
      continue;
    }
    try {
      const canonicalRoot = fs.realpathSync.native(root);
      const canonicalCandidate = fs.realpathSync.native(candidate);
      if (isPathInsideDir(canonicalRoot, canonicalCandidate)) {
        return canonicalCandidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

const ignoreStdinError = () => undefined;

async function readStdin() {
  if (process.stdin.isTTY) {
    return null;
  }
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("close", onClose);
      process.stdin.removeListener("error", onErr);
      // Keep a no-op error listener attached across destroy() so async stream errors cannot crash.
      process.stdin.on("error", ignoreStdinError);
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {
        // Ignore stream teardown errors.
      }
      resolve(value);
    };
    const onData = (c) => {
      total += c.length;
      if (total > MAX_STDIN_BYTES) {
        finish(null);
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onClose = () => finish(null);
    const onErr = () => finish(null);
    const timer = setTimeout(() => finish(null), STDIN_TIMEOUT_MS);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onClose);
    process.stdin.on("error", onErr);
  });
}

async function main() {
  try {
    const raw = await readStdin();
    if (raw === null || !raw.trim()) {
      process.stdout.write("{}\n");
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      process.stdout.write("{}\n");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      process.stdout.write("{}\n");
      return;
    }
    const eventName =
      typeof parsed.hook_event_name === "string" && parsed.hook_event_name.trim()
        ? parsed.hook_event_name.trim()
        : "UserPromptSubmit";
    if (
      (eventName !== "UserPromptSubmit" && eventName !== "Stop") ||
      (eventName === "Stop" && parsed.stop_hook_active === true)
    ) {
      process.stdout.write("{}\n");
      return;
    }

    const runtimeCfg = readPluginRuntimeConfig();
    const modPath = resolveHooksModule(runtimeCfg);
    if (!modPath) {
      process.stdout.write("{}\n");
      return;
    }
    const { evaluateCodexHook } = await import(pathToFileURL(modPath).href);
    const out = evaluateCodexHook(raw, {
      marshaiHome: process.env.MARSHAI_HOME?.trim() || runtimeCfg?.marshaiHome || undefined,
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

void main();
