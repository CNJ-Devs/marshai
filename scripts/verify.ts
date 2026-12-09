import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

interface GateDefinition {
  id: string;
  command: string;
  args: string[];
  budget_ms: number;
  description: string;
}

interface GateResult {
  id: string;
  description: string;
  status: "passed" | "failed" | "skipped";
  duration_ms: number;
  budget_ms: number;
  over_budget: boolean;
  exit_code?: number | null;
}

interface GitSnapshot {
  git_head: string;
  git_branch: string;
  working_tree_clean: boolean;
  working_tree_hash: string;
  snapshot_complete: boolean;
  snapshot_error?: string;
}

function hashGitStdout(
  args: string[]
): Promise<{ byteLength: number; digest: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const hasher = crypto.createHash("sha256");
    let byteLength = 0;
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      byteLength += chunk.length;
      hasher.update(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString("utf8");
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `git ${args.join(" ")} exited with code ${code}: ${stderr.trim()}`
          )
        );
        return;
      }
      resolve({
        byteLength,
        digest: hasher.digest("hex"),
      });
    });
  });
}

async function readGitSnapshot(): Promise<GitSnapshot> {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const porcelainV2 = execFileSync(
      "git",
      [
        "-c",
        "status.showUntrackedFiles=all",
        "status",
        "--porcelain=v2",
        "--ignore-submodules=none",
        "-uall",
        "-z",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      }
    );
    const v2Records = porcelainV2.split("\0");
    for (let i = 0; i < v2Records.length; i += 1) {
      const rec = v2Records[i];
      if (!rec) {
        continue;
      }
      if (rec.startsWith("1 ") || rec.startsWith("2 ") || rec.startsWith("u ")) {
        const subField = rec.split(" ", 4)[2] ?? "";
        if (
          subField.startsWith("S") &&
          (subField[2] === "M" || subField[3] === "U")
        ) {
          return {
            git_head: head,
            git_branch: branch,
            working_tree_clean: false,
            working_tree_hash: "incomplete",
            snapshot_complete: false,
          };
        }
        if (rec.startsWith("2 ")) {
          i += 1;
        }
      }
    }

    const porcelainHash = await hashGitStdout([
      "-c",
      "status.showUntrackedFiles=all",
      "status",
      "--porcelain",
      "--ignore-submodules=none",
      "-uall",
      "-z",
    ]);
    const indexHash = await hashGitStdout(["ls-files", "-s", "-z"]);
    const diffHash = await hashGitStdout([
      "diff",
      "--ignore-submodules=none",
      "HEAD",
    ]);
    const porcelainV2Digest = crypto
      .createHash("sha256")
      .update(porcelainV2)
      .digest("hex");
    const untrackedRaw = execFileSync(
      "git",
      ["ls-files", "-z", "--others", "--exclude-standard"],
      {
        cwd: REPO_ROOT,
        maxBuffer: 10 * 1024 * 1024,
      }
    );
    const untrackedFiles: Buffer[] = [];
    let offset = 0;
    while (offset < untrackedRaw.length) {
      const nul = untrackedRaw.indexOf(0, offset);
      const end = nul === -1 ? untrackedRaw.length : nul;
      if (end > offset) {
        untrackedFiles.push(untrackedRaw.subarray(offset, end));
      }
      offset = end + 1;
    }
    untrackedFiles.sort(Buffer.compare);

    const hasher = crypto.createHash("sha256");
    hasher.update(`${Buffer.byteLength(head)}\0`);
    hasher.update(head);
    hasher.update("\0");
    hasher.update(`${porcelainHash.byteLength}\0${porcelainHash.digest}\0`);
    hasher.update(`${Buffer.byteLength(porcelainV2)}\0${porcelainV2Digest}\0`);
    hasher.update(`${indexHash.byteLength}\0${indexHash.digest}\0`);
    hasher.update(`${diffHash.byteLength}\0${diffHash.digest}\0`);

    const repoRootBuf = Buffer.from(REPO_ROOT);
    const sepBuf = Buffer.from(path.sep);
    const hasTrailingSep = REPO_ROOT.endsWith(path.sep);
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    for (const relBuf of untrackedFiles) {
      const absBuf = hasTrailingSep
        ? Buffer.concat([repoRootBuf, relBuf])
        : Buffer.concat([repoRootBuf, sepBuf, relBuf]);
      const relLabel = relBuf.toString("utf8");
      hasher.update(Buffer.from(`\0untracked:${relBuf.length}:`));
      hasher.update(relBuf);
      hasher.update(Buffer.from("\0"));
      try {
        const stat = fs.lstatSync(absBuf);
        if (stat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(absBuf, { encoding: "buffer" });
          const linkDigest = crypto
            .createHash("sha256")
            .update(linkTarget)
            .digest("hex");
          hasher.update(`120000\0${linkTarget.length}\0${linkDigest}\0`);
        } else if (stat.isFile()) {
          const gitMode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
          const fileHasher = crypto.createHash("sha256");
          let totalBytes = 0;
          const fd = fs.openSync(absBuf, "r");
          try {
            let bytesRead = 0;
            do {
              bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
              if (bytesRead > 0) {
                totalBytes += bytesRead;
                fileHasher.update(chunkBuf.subarray(0, bytesRead));
              }
            } while (bytesRead > 0);
          } finally {
            fs.closeSync(fd);
          }
          hasher.update(`${gitMode}\0${totalBytes}\0${fileHasher.digest("hex")}\0`);
        } else {
          return {
            git_head: head,
            git_branch: branch,
            working_tree_clean: false,
            working_tree_hash: "incomplete",
            snapshot_complete: false,
            snapshot_error: `Unsupported untracked entry type for "${relLabel}" (mode ${stat.mode}).`,
          };
        }
      } catch (err) {
        return {
          git_head: head,
          git_branch: branch,
          working_tree_clean: false,
          working_tree_hash: "incomplete",
          snapshot_complete: false,
          snapshot_error: `Failed to hash untracked file "${relLabel}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const hash = hasher.digest("hex").slice(0, 16);

    return {
      git_head: head,
      git_branch: branch,
      working_tree_clean: porcelainHash.byteLength === 0,
      working_tree_hash: hash,
      snapshot_complete: true,
    };
  } catch (err) {
    return {
      git_head: "unavailable",
      git_branch: "unavailable",
      working_tree_clean: false,
      working_tree_hash: "unavailable",
      snapshot_complete: false,
      snapshot_error: err instanceof Error ? err.message : String(err),
    };
  }
}

function runGate(
  gate: GateDefinition,
  env: Record<string, string>
): GateResult {
  console.log(
    `\n=== [verify] Running gate: ${gate.id} (budget ${gate.budget_ms}ms — ${gate.description}) ===`
  );
  const startedAt = Date.now();
  const proc = spawnSync(gate.command, gate.args, {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
  const durationMs = Date.now() - startedAt;
  const passed = proc.status === 0;
  return {
    id: gate.id,
    description: gate.description,
    status: passed ? "passed" : "failed",
    duration_ms: durationMs,
    budget_ms: gate.budget_ms,
    over_budget: durationMs > gate.budget_ms,
    exit_code: proc.status,
  };
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

export function validateReceiptTarget(receiptEnv: string): string {
  const repo = fs.realpathSync.native(REPO_ROOT);
  const absolute = path.isAbsolute(receiptEnv) ? receiptEnv : process.cwd() + path.sep + receiptEnv;
  const root = path.parse(absolute).root;
  let candidate = root;
  // Canonicalize existing parents, including system aliases such as /tmp on macOS.
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const parent = candidate;
    candidate = path.resolve(parent, part);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      if (i === parts.length - 1 || isPathInsideDir(repo, parent)) {
        throw new Error(`Refusing symlink MARSHAI_RECEIPT_PATH destination (${candidate}).`);
      }
    } else if (stat && i < parts.length - 1 && !stat.isDirectory()) {
      throw new Error(`Refusing non-directory receipt parent (${candidate}).`);
    }
    if (stat) candidate = fs.realpathSync.native(candidate);
  }
  if (candidate === "/dev/null" && fs.lstatSync(candidate).isCharacterDevice()) return candidate;
  const target = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (target && !target.isFile()) {
    throw new Error(`Refusing non-regular MARSHAI_RECEIPT_PATH destination (${candidate}).`);
  }
  if (isPathInsideDir(repo, candidate)) {
    const ignored = spawnSync("git", ["check-ignore", "-q", "--", candidate], { cwd: repo });
    if (ignored.status !== 0) {
      throw new Error(`Refusing MARSHAI_RECEIPT_PATH inside repository (${candidate}) unless git-ignored.`);
    }
  }
  return candidate;
}

function writeReceipt(destination: string, receipt: object): void {
  const target = validateReceiptTarget(destination);
  const data = JSON.stringify(receipt, null, 2) + "\n";
  if (target === "/dev/null") {
    fs.writeFileSync(target, data);
    return;
  }
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  if (validateReceiptTarget(destination) !== target || fs.realpathSync.native(parent) !== parent) {
    throw new Error(`Receipt directory changed during verification (${parent}).`);
  }
  const mode = (fs.lstatSync(target, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
  const tmp = path.join(parent, `.marshai-receipt-${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function main(): Promise<void> {
  const receiptEnv = process.env.MARSHAI_RECEIPT_PATH?.trim();
  if (receiptEnv) validateReceiptTarget(receiptEnv);

  const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? "") };
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const gates: GateDefinition[] = [
    {
      id: "static:prebuild",
      command: process.execPath,
      args: ["--import", "tsx", "scripts/check-static.ts", "--prebuild"],
      budget_ms: 3000,
      description:
        "Schema sync, MCP/Skill contract sync, default safety & stdio stdout check",
    },
    {
      id: "typecheck",
      command: pnpmCmd,
      args: ["typecheck"],
      budget_ms: 10000,
      description: "TypeScript strict typecheck",
    },
    {
      id: "build",
      command: pnpmCmd,
      args: ["build"],
      budget_ms: 10000,
      description: "Compile dist/ artifacts and set executable bit",
    },
    {
      id: "static:dist",
      command: process.execPath,
      args: ["--import", "tsx", "scripts/check-static.ts", "--check-dist"],
      budget_ms: 3000,
      description:
        "Verify built dist/index.js shebang, permissions, and package files",
    },
    {
      id: "test:unit-compat",
      command: process.execPath,
      args: [path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"), "run"],
      budget_ms: 5000,
      description:
        "Unit, runtime schema, strategy, wait CLI, and legacy compatibility suite",
    },
    {
      id: "test:e2e",
      command: process.execPath,
      args: [
        path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "--config",
        "vitest.e2e.config.ts",
      ],
      budget_ms: 30000,
      description: "Built-artifact stdio MCP & CLI E2E regression suite",
    },
  ];

  const results: GateResult[] = [];
  let failed = false;

  for (const gate of gates) {
    if (failed) {
      results.push({ id: gate.id, description: gate.description, status: "skipped",
        duration_ms: 0, budget_ms: gate.budget_ms, over_budget: false });
    } else {
      const result = runGate(gate, env);
      results.push(result);
      failed = result.status === "failed";
    }
  }
  const overBudgetGates = results.filter(r => r.over_budget)
    .map(({ id, duration_ms, budget_ms }) => ({ id, duration_ms, budget_ms }));

  const gitSnapshot = await readGitSnapshot();
  if (!gitSnapshot.snapshot_complete) {
    console.error(
      `[verify] Snapshot incomplete: ${gitSnapshot.snapshot_error ?? "unknown error"}`
    );
    failed = true;
  }
  const receipt: Record<string, unknown> = {
    schema: "marshai-verify-receipt/v1",
    overall_status: failed ? "failed" : "passed",
    verified_at: new Date().toISOString(),
    node_version: process.version,
    ...gitSnapshot,
    coverage: {
      static_contracts: true,
      built_stdio_mcp_e2e: !failed,
      legacy_v01_v02_compat: !failed,
      moved_install_regression: !failed,
      recursion_guard_e2e: !failed,
    },
    over_budget_gates: overBudgetGates,
    gates: results,
  };

  if (receiptEnv) {
    try {
      writeReceipt(receiptEnv, receipt);
    } catch (err) {
      const writeErr = err instanceof Error ? err.message : String(err);
      console.error(`[verify] Failed writing receipt: ${writeErr}`);
      failed = true;
      receipt.overall_status = "failed";
      receipt.receipt_write_error = writeErr;
    }
  }

  console.log("\n--- MARSHAI VERIFICATION RECEIPT ---");
  console.log(JSON.stringify(receipt, null, 2));

  if (failed) {
    process.exitCode = 1;
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) void main().catch((err) => {
  console.error(
    `[verify] Fatal error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
});
