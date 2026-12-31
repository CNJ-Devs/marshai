import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDefaultConfig } from "../src/config.js";
import { MARSHAI_VERSION } from "../src/runtime.js";
import { TASK_RESULT_SCHEMA } from "../src/schema.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

interface PackageManifest {
  name: string;
  version: string;
  license?: string;
  publishConfig?: { access?: string };
  repository?: { url?: string };
  engines?: { node?: string };
  scripts?: { prepublishOnly?: string };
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
        const mcpAppSource = readRepoFile("src/ui/mcp-app.ts");
        const legionToolsSource = readRepoFile("src/legion/tools.ts");
        const skillDoc = readRepoFile("skills/marshai/SKILL.md");
        const readmeDoc = readRepoFile("README.md");

        const modelVisibleTools = [
          ...`${serverSource}\n${mcpAppSource}\n${legionToolsSource}`.matchAll(
            /registerTool\(\s*"(marshai_[a-z_]+)"/g
          ),
        ]
          .map((match) => match[1]!)
          .filter((name) => !name.startsWith("marshai_app_"));

        assert.ok(
          modelVisibleTools.length >= 10,
          `Expected at least 10 model-visible MCP tools, found ${modelVisibleTools.length}`
        );
        assert.ok(
          modelVisibleTools.includes("marshai_dashboard"),
          'Expected model-visible MCP tool "marshai_dashboard" to be registered in src/ui/mcp-app.ts'
        );
        assert.ok(
          modelVisibleTools.includes("marshai_mission"),
          'Expected model-visible MCP tool "marshai_mission" to be registered in src/legion/tools.ts'
        );
        assert.ok(
          modelVisibleTools.includes("marshai_wargame"),
          'Expected model-visible MCP tool "marshai_wargame" to be registered in src/legion/tools.ts'
        );
        assert.ok(
          modelVisibleTools.includes("marshai_board"),
          'Expected model-visible MCP tool "marshai_board" to be registered in src/legion/tools.ts'
        );

        for (const tool of modelVisibleTools) {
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
        const cliOnlyFiles = new Set([
          path.join(REPO_ROOT, "src", "index.ts"),
        ]);
        const guardedFiles = listTsFiles(path.join(REPO_ROOT, "src")).filter(
          (absPath) => !cliOnlyFiles.has(absPath)
        );
        assert.ok(
          guardedFiles.length >= 40,
          `Expected stdio-stdout-safety to scan all stdio-critical src/**/*.ts modules, found ${guardedFiles.length}`
        );
        const disallowedStdoutRe =
          /\b(?:console\.(?:log|info|debug|dir|table)|process\.stdout\.write)\s*\(/;
        for (const absPath of guardedFiles) {
          const content = fs.readFileSync(absPath, "utf8");
          const match = disallowedStdoutRe.exec(content);
          assert.equal(
            match,
            null,
            `Disallowed stdout write (${match?.[0]?.trim() ?? "stdout"}) in stdio-critical module ${path.relative(REPO_ROOT, absPath)} (use console.error instead)`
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
          "dist/index.js",
          'package.json bin.marshai must be "dist/index.js"'
        );
        assert.equal(pkg.license, "MIT", "package.json license must be MIT");
        assert.equal(pkg.publishConfig?.access, "public", "publishConfig.access must be public");
        assert.ok(
          typeof pkg.repository?.url === "string" && pkg.repository.url.includes("CNJ-Devs/marshai"),
          "repository.url must reference CNJ-Devs/marshai"
        );
        assert.ok(
          typeof pkg.engines?.node === "string" && pkg.engines.node.length > 0,
          "engines.node must specify a Node.js version range"
        );
        assert.ok(
          typeof pkg.scripts?.prepublishOnly === "string" && pkg.scripts.prepublishOnly.length > 0,
          "scripts.prepublishOnly must specify a command"
        );
        const files = pkg.files ?? [];
        for (const required of ["dist", "skills", "schemas", "LICENSE", "README.md"]) {
          assert.ok(files.includes(required), `package.json files must include "${required}"`);
        }

        for (const entry of files) {
          if (entry === "dist" && !checkDist) {
            continue;
          }
          if (entry === "strategies" && !fs.existsSync(path.join(REPO_ROOT, entry))) {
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

          const dashboardHtml = path.join(REPO_ROOT, "dist", "ui", "dashboard.html");
          assert.ok(
            fs.existsSync(dashboardHtml),
            "Built single-file MCP App UI dist/ui/dashboard.html is missing"
          );
          const htmlStat = fs.statSync(dashboardHtml);
          assert.ok(
            htmlStat.size > 1000 && htmlStat.size < 10 * 1024 * 1024,
            `dist/ui/dashboard.html size out of bounds: ${htmlStat.size} bytes`
          );
          const htmlContent = fs.readFileSync(dashboardHtml, "utf8");
          assert.equal(
            /<script[^>]+src=["']https?:\/\//i.test(htmlContent),
            false,
            "dist/ui/dashboard.html must not reference external http(s) scripts"
          );
          assert.equal(
            /<link[^>]+href=["']https?:\/\//i.test(htmlContent),
            false,
            "dist/ui/dashboard.html must not reference external http(s) stylesheets or resources"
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
