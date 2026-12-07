import { execFileSync, spawnSync } from "node:child_process";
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
  description: string;
}

interface GateResult {
  id: string;
  description: string;
  status: "passed" | "failed" | "skipped";
  duration_ms: number;
  exit_code?: number | null;
}

interface GitSnapshot {
  git_head: string;
  git_branch: string;
  working_tree_clean: boolean;
  working_tree_hash: string;
}

function readGitSnapshot(): GitSnapshot {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const diffHead = execFileSync("git", ["diff", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    const hash = crypto
      .createHash("sha256")
      .update(head)
      .update("\0")
      .update(porcelain)
      .update("\0")
      .update(diffHead)
      .digest("hex")
      .slice(0, 16);

    return {
      git_head: head,
      git_branch: branch,
      working_tree_clean: porcelain.trim().length === 0,
      working_tree_hash: hash,
    };
  } catch {
    return {
      git_head: "unavailable",
      git_branch: "unavailable",
      working_tree_clean: false,
      working_tree_hash: "unavailable",
    };
  }
}

function runGate(
  gate: GateDefinition,
  env: Record<string, string>
): GateResult {
  console.log(`\n=== [verify] Running gate: ${gate.id} (${gate.description}) ===`);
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
    exit_code: proc.status,
  };
}

function main(): void {
  const nodeBinDir = path.dirname(process.execPath);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  env.PATH = `${nodeBinDir}:${env.PATH ?? "/usr/bin:/bin"}`;

  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const gates: GateDefinition[] = [
    {
      id: "static:prebuild",
      command: pnpmCmd,
      args: ["exec", "tsx", "scripts/check-static.ts", "--prebuild"],
      description: "Schema sync, MCP/Skill contract sync, default safety & stdio stdout check",
    },
    {
      id: "typecheck",
      command: pnpmCmd,
      args: ["typecheck"],
      description: "TypeScript strict typecheck",
    },
    {
      id: "build",
      command: pnpmCmd,
      args: ["build"],
      description: "Compile dist/ artifacts and set executable bit",
    },
    {
      id: "static:dist",
      command: pnpmCmd,
      args: ["exec", "tsx", "scripts/check-static.ts", "--check-dist"],
      description: "Verify built dist/index.js shebang, permissions, and package files",
    },
    {
      id: "test:unit-compat",
      command: pnpmCmd,
      args: ["test"],
      description: "Unit, runtime schema, wait CLI, and legacy backward-compatibility suite",
    },
    {
      id: "test:e2e",
      command: pnpmCmd,
      args: ["test:e2e"],
      description: "Built-artifact stdio MCP & CLI E2E regression suite",
    },
  ];

  const results: GateResult[] = [];
  let failed = false;

  for (let i = 0; i < gates.length; i += 1) {
    const gate = gates[i];
    if (!gate) {
      continue;
    }
    const res = runGate(gate, env);
    results.push(res);
    if (res.status === "failed") {
      failed = true;
      for (const skippedGate of gates.slice(i + 1)) {
        results.push({
          id: skippedGate.id,
          description: skippedGate.description,
          status: "skipped",
          duration_ms: 0,
        });
      }
      break;
    }
  }

  const gitSnapshot = readGitSnapshot();
  const receipt = {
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
    gates: results,
  };

  if (process.env.MARSHAI_RECEIPT_PATH) {
    const receiptPath = path.resolve(process.env.MARSHAI_RECEIPT_PATH);
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  }

  console.log("\n--- MARSHAI VERIFICATION RECEIPT ---");
  console.log(JSON.stringify(receipt, null, 2));

  if (failed) {
    process.exitCode = 1;
  }
}

main();
