import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDefaultConfig } from "../src/config.js";
import {
  loadBundledDefaultGatePolicy,
  loadRepoGateConfig,
} from "../src/gate.js";
import { MARSHAI_VERSION } from "../src/runtime.js";
import { TASK_RESULT_SCHEMA } from "../src/schema.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

interface PackageManifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  files?: string[];
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function listTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const prebuild = args.has("--prebuild");
  const checkDist =
    args.has("--check-dist") ||
    (!prebuild && fs.existsSync(path.join(REPO_ROOT, "dist", "index.js")));

  const checks: Array<{ name: string; fn: () => void }> = [
    {
      name: "schema-sync",
      fn: () => {
        const diskSchema = JSON.parse(
          readRepoFile("schemas/task-result.schema.json")
        ) as unknown;
        assert.deepEqual(
          TASK_RESULT_SCHEMA,
          diskSchema,
          "src/schema.ts TASK_RESULT_SCHEMA drifted from schemas/task-result.schema.json"
        );
      },
    },
    {
      name: "version-sync",
      fn: () => {
        const pkg = JSON.parse(readRepoFile("package.json")) as PackageManifest;
        assert.equal(
          pkg.version,
          MARSHAI_VERSION,
          `package.json version (${pkg.version}) differs from src/runtime.ts MARSHAI_VERSION (${MARSHAI_VERSION})`
        );
      },
    },
    {
      name: "mcp-skill-readme-contract-sync",
      fn: () => {
        const serverSource = readRepoFile("src/server.ts");
        const skillDoc = readRepoFile("skills/marshai/SKILL.md");
        const readmeDoc = readRepoFile("README.md");

        const toolNames = [
          ...serverSource.matchAll(/registerTool\(\s*"(marshai_[a-z_]+)"/g),
        ].map((match) => match[1]);
        assert.ok(
          toolNames.length >= 6,
          `Expected at least 6 registered MCP tools, found ${toolNames.length}`
        );

        for (const tool of toolNames) {
          assert.ok(
            skillDoc.includes(tool),
            `MCP tool "${tool}" is missing from skills/marshai/SKILL.md`
          );
          assert.ok(
            readmeDoc.includes(tool),
            `MCP tool "${tool}" is missing from README.md`
          );
        }

        const keyParams = [
          "cwd",
          "prompt",
          "executor",
          "model",
          "effort",
          "worktree",
          "wait_ms",
          "task_id",
          "check_health",
        ];
        for (const param of keyParams) {
          assert.ok(
            serverSource.includes(`${param}:`),
            `Key MCP parameter "${param}" missing from src/server.ts`
          );
          assert.ok(
            skillDoc.includes(param),
            `Key MCP parameter "${param}" missing from skills/marshai/SKILL.md`
          );
        }
      },
    },
    {
      name: "default-safety-and-policy-integrity",
      fn: () => {
        const cfg = getDefaultConfig();
        const defaultProfile = cfg.executors[cfg.defaultExecutor];
        assert.ok(
          defaultProfile && defaultProfile.enabled,
          `defaultExecutor "${cfg.defaultExecutor}" must exist and be enabled`
        );

        for (const [name, profile] of Object.entries(cfg.executors)) {
          assert.notEqual(
            profile.sandbox,
            "danger-full-access",
            `Default profile "${name}" must not use danger-full-access sandbox`
          );
          assert.equal(
            profile.useOutputSchema,
            true,
            `Default profile "${name}" must enforce useOutputSchema: true`
          );
        }

        for (const rule of cfg.policy?.rules ?? []) {
          assert.ok(
            cfg.executors[rule.executor],
            `Default policy rule "${rule.id}" references unknown executor "${rule.executor}"`
          );
        }
      },
    },
    {
      name: "stdio-stdout-safety",
      fn: () => {
        const guardedFiles = [
          path.join(REPO_ROOT, "src", "server.ts"),
          path.join(REPO_ROOT, "src", "runner.ts"),
          path.join(REPO_ROOT, "src", "store.ts"),
          path.join(REPO_ROOT, "src", "schema.ts"),
          path.join(REPO_ROOT, "src", "runtime.ts"),
          path.join(REPO_ROOT, "src", "audit.ts"),
          path.join(REPO_ROOT, "src", "gate.ts"),
          ...listTsFiles(path.join(REPO_ROOT, "src", "adapters")),
        ];
        for (const absPath of guardedFiles) {
          const content = fs.readFileSync(absPath, "utf8");
          assert.equal(
            /\bconsole\.log\s*\(/.test(content),
            false,
            `Disallowed console.log() in stdio-critical module ${path.relative(REPO_ROOT, absPath)} (use console.error instead)`
          );
        }
      },
    },
    {
      name: "package-manifest-and-dist-integrity",
      fn: () => {
        const pkg = JSON.parse(readRepoFile("package.json")) as PackageManifest;
        assert.equal(
          pkg.bin?.marshai,
          "./dist/index.js",
          'package.json bin.marshai must be "./dist/index.js"'
        );
        const files = pkg.files ?? [];
        assert.ok(files.includes("dist"), 'package.json files must include "dist"');
        assert.ok(files.includes("policies"), 'package.json files must include "policies"');
        assert.ok(files.includes("skills"), 'package.json files must include "skills"');
        assert.ok(files.includes("schemas"), 'package.json files must include "schemas"');

        for (const entry of files) {
          if (entry === "dist" && !checkDist) {
            continue;
          }
          const full = path.join(REPO_ROOT, entry);
          assert.ok(
            fs.existsSync(full),
            `package.json files entry "${entry}" does not exist on disk`
          );
        }

        if (checkDist) {
          const distEntry = path.join(REPO_ROOT, "dist", "index.js");
          assert.ok(fs.existsSync(distEntry), "Built entrypoint dist/index.js is missing");
          const firstLine = fs.readFileSync(distEntry, "utf8").split(/\r?\n/, 1)[0];
          assert.equal(
            firstLine,
            "#!/usr/bin/env node",
            "dist/index.js must start with #!/usr/bin/env node"
          );
          const stat = fs.statSync(distEntry);
          assert.notEqual(
            stat.mode & 0o111,
            0,
            "dist/index.js must have executable permission bits set"
          );
        }
      },
    },
    {
      name: "repo-gate-config-and-external-policy-valid",
      fn: () => {
        const repoGateConfig = loadRepoGateConfig(REPO_ROOT);
        assert.ok(
          repoGateConfig !== null,
          ".marshai-gate.json must exist at repo root and load cleanly"
        );

        const defaultPolicyPath = path.join(REPO_ROOT, "policies", "default-gate.json");
        loadBundledDefaultGatePolicy(defaultPolicyPath);

        assert.ok(
          fs.existsSync(path.join(REPO_ROOT, "policies", "README.md")),
          "policies/README.md must exist"
        );
      },
    },
    {
      name: "gate-mechanism-purity",
      fn: () => {
        const gateSource = readRepoFile("src/gate.ts");
        const forbiddenHardcoded = [
          "k8s/**",
          "helm/**",
          "Caddyfile*",
          "docker-compose",
          "compose.yml",
          "*.tf",
          "*.sql",
        ];
        for (const token of forbiddenHardcoded) {
          assert.equal(
            gateSource.includes(token),
            false,
            `src/gate.ts must stay policy-agnostic and must not hardcode downstream rule "${token}"`
          );
        }
      },
    },
  ];

  let failed = 0;
  for (const check of checks) {
    try {
      check.fn();
      console.log(`[check:static] PASS ${check.name}`);
    } catch (err) {
      failed += 1;
      console.error(
        `[check:static] FAIL ${check.name}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main();
