/**
 * Antigravity PreInvocation hook wrapper for MarshAI.
 * Short-circuits mid-turn calls (`invocationNum !== 0`) BEFORE importing any heavy module (<1ms),
 * enforces bounded stdin reads with timeout, validates MarshAI package root before dynamic import,
 * and strictly fails open with `{}` on any error.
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

function isValidMarshaiPackageRoot(candidateRoot) {
  if (typeof candidateRoot !== "string" || !candidateRoot || candidateRoot.includes("\0")) {
    return false;
  }
  if (!path.isAbsolute(candidateRoot)) {
    return false;
  }
  try {
    const rootStat = fs.lstatSync(candidateRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    const pkgPath = path.join(candidateRoot, "package.json");
    if (!isRegularNonSymlinkFile(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg?.name === "marshai";
  } catch {
    return false;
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

  for (const root of roots) {
    if (!isValidMarshaiPackageRoot(root)) continue;
    const candidate = path.join(root, "dist", "hosts", "hooks.js");
    if (isRegularNonSymlinkFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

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
      process.stdin.removeListener("error", onErr);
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
    const onErr = () => finish(null);
    const timer = setTimeout(() => finish(null), STDIN_TIMEOUT_MS);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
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
    // Fast-path skip mid-turn model calls BEFORE importing dist/hosts/hooks.js.
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed.invocationNum !== undefined && parsed.invocationNum !== 0)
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
    const { evaluateAntigravityPreInvocationHook } = await import(pathToFileURL(modPath).href);
    const out = evaluateAntigravityPreInvocationHook(raw, {
      marshaiHome: process.env.MARSHAI_HOME?.trim() || runtimeCfg?.marshaiHome || undefined,
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

void main();
