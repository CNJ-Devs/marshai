import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHostCliInvocation,
  findExecutableInPath,
  isEphemeralPackagePath,
  runSetup,
} from "../src/setup.js";
import {
  createFakeCliSpawnFn,
  createFakePackageRoot,
  makeExecutable,
} from "./setup-fixture.js";

describe("setup from package runner caches", () => {
  const cachedRoot = "/tmp/home/.npm/_npx/abc123/node_modules/marshai";

  it.each([
    [cachedRoot, true],
    [String.raw`C:\Users\me\pnpm\dlx\abc\node_modules\marshai`, true],
    [String.raw`C:\Users\me\AppData\Local\pnpm-cache\dlx\abc\pkg\node_modules\marshai`, true],
    ["/tmp/dlx-cache/abc", true],
    ["/tmp/.pnpm-store/v3/pkg", true],
    ["/usr/local/lib/node_modules/marshai/dist/index.js", false],
    ["/tmp/_npx-clone/pnpm/dlx-tools/marshai", false],
  ] as const)("classifies %s", (target, expected) => {
    expect(isEphemeralPackagePath(target)).toBe(expected);
  });

  it("rejects cached MCP and skill registrations before writing any files", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-cache-guard-"));
    try {
      for (const flags of [{}, { skipMcp: true }, { skipSkill: true }]) {
        const result = await runSetup({
          ...flags, homeDir, packageRoot: cachedRoot, hosts: ["cursor"],
          env: { PATH: "" }, skipDoctor: true,
        });
        expect(result).toMatchObject({
          ok: false, dryRun: false, entrypoint: path.join(cachedRoot, "dist", "index.js"),
          error: expect.stringContaining(`Refusing to register ephemeral npx/dlx cache path (${cachedRoot})`),
          config: { path: path.join(homeDir, ".config", "marshai", "config.json"), status: "skipped" },
          hosts: [], skills: [],
        });
        expect(fs.readdirSync(homeDir)).toEqual([]);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("allows persistent registration, an explicit entrypoint, and config-only setup", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-global-install-"));
    try {
      const packageRoot = path.join(base, "lib", "node_modules", "marshai");
      fs.mkdirSync(path.dirname(packageRoot), { recursive: true });
      fs.renameSync(createFakePackageRoot(base).packageRoot, packageRoot);
      const options = {
        homeDir: path.join(base, "home"), env: { PATH: "" }, dryRun: true, skipStrategy: true,
      };
      const persistent = await runSetup({ ...options, packageRoot, hosts: ["cursor"] });
      expect(persistent).toMatchObject({
        ok: true, hosts: [{ status: "would_create" }], skills: [{ status: "would_create" }],
      });
      const explicit = await runSetup({
        ...options, packageRoot: cachedRoot, entrypoint: persistent.entrypoint,
        hosts: ["cursor"], skipSkill: true,
      });
      expect(explicit).toMatchObject({ ok: true, hosts: [{ status: "would_create" }] });
      const configOnly = await runSetup({
        ...options, packageRoot: cachedRoot, skipMcp: true, skipSkill: true,
      });
      expect(configOnly).toMatchObject({
        ok: true, config: { status: "would_create" }, hosts: [], skills: [],
      });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("setup inspection errors, env propagation, and Windows PATHEXT", () => {
  it("distinguishes inspection errors, supports CLAUDE_CONFIG_DIR, preserves env/envFile, rolls back Claude failures, propagates MARSHAI_HOME, checks dist, and resolves PATHEXT", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-setup-edge-"));
    try {
    const homeDir = path.join(base, "home");
    const binDir = path.join(base, "bin");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // 1. Codex inspection failures (invalid TOML and unrelated `not found` errors) must return error in dryRun/apply and never call add
    const realErrText = "Error parsing config.toml: invalid TOML at line 3";
    makeExecutable(path.join(binDir, "codex"), "#!/bin/sh\n");

    // 2. Malformed ~/.claude.json must return error (dryRun and apply) without calling add
    makeExecutable(path.join(binDir, "claude"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(homeDir, ".claude.json"), "{ broken", "utf8");

    let claudeErrCalled = false;
    for (const dryRun of [true, false]) {
      const codexCalls: string[][] = [];
      const errInspect = await runSetup({
        homeDir,
        packageRoot,
        entrypoint,
        hosts: ["codex", "claude"],
        nodePath: "/node",
        env: { PATH: binDir },
        dryRun,
        skipSkill: true,
        skipDoctor: true,
        spawnFn: createFakeCliSpawnFn((cmd, args) => {
          if (path.basename(cmd) === "claude") {
            claudeErrCalled = true;
            return { code: 0 };
          }
          codexCalls.push(args);
          return { code: 1, stderr: `${realErrText}\n` };
        }),
      });
      expect(errInspect.ok).toBe(false);
      expect(errInspect.hosts.map((h) => h.status)).toEqual(["error", "error"]);
      expect(codexCalls).toEqual([["mcp", "get", "marshai", "--json"]]);
    }
    expect(claudeErrCalled).toBe(false);

    for (const errText of [
      "/bin/sh: codex-backend: not found",
      "/bin/sh: 1: /opt/MCP Server/codex-backend: not found",
      "Error: No MCP server named 'marshai-backup' found.",
      "Error: No MCP server named marshai-backup found.",
      "Error: No MCP server named 'MarshAI' found.",
    ]) {
      for (const dryRun of [true, false]) {
        const codexCalls: string[][] = [];
        let claudeCalled = false;
        const errInspect = await runSetup({
          homeDir,
          packageRoot,
          entrypoint,
          hosts: ["codex", "claude"],
          nodePath: "/node",
          env: { PATH: binDir },
          dryRun,
          skipSkill: true,
          skipDoctor: true,
          spawnFn: createFakeCliSpawnFn((cmd, args) => {
            if (path.basename(cmd).includes("claude")) {
              claudeCalled = true;
            } else {
              codexCalls.push(args);
            }
            return { code: 1, stderr: `${errText}\n` };
          }),
        });
        expect(errInspect.ok).toBe(false);
        expect(errInspect.hosts.map((h) => h.status)).toEqual(["error", "error"]);
        expect(codexCalls).toEqual([["mcp", "get", "marshai", "--json"]]);
        expect(claudeCalled).toBe(false);
      }
    }

    // 3. CLAUDE_CONFIG_DIR isolation + Claude env preservation & rollback on failed replacement add
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: { marshai: { type: "stdio", command: "/node", args: [entrypoint] } },
      })
    );
    const customClaudeDir = path.join(base, "claude-profile");
    fs.mkdirSync(customClaudeDir, { recursive: true });
    const customClaudeJson = path.join(customClaudeDir, ".claude.json");
    fs.writeFileSync(
      customClaudeJson,
      JSON.stringify({
        mcpServers: {
          marshai: {
            type: "stdio",
            command: "/old-node",
            args: ["/old/index.js"],
            env: { CUSTOM_TOKEN: "keep-me" },
          },
        },
      })
    );

    const rollbackReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir, CLAUDE_CONFIG_DIR: customClaudeDir },
      skipDoctor: true,
      spawnFn: createFakeCliSpawnFn((_cmd, args) => {
        if (args[1] === "remove") {
          const cfg = JSON.parse(fs.readFileSync(customClaudeJson, "utf8"));
          delete cfg.mcpServers.marshai;
          fs.writeFileSync(customClaudeJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        if (args[1] === "add") {
          const sep = args.indexOf("--");
          const cmdArg = args[sep + 1];
          if (cmdArg === "/new-node") {
            return { code: 1, stderr: "simulated config lock on add\n" };
          }
          const cfg = JSON.parse(fs.readFileSync(customClaudeJson, "utf8"));
          cfg.mcpServers = cfg.mcpServers || {};
          const env: Record<string, string> = {};
          for (let i = 0; i < sep; i++) {
            if (args[i] === "-e" && args[i + 1]) {
              const [k, ...rest] = args[i + 1].split("=");
              env[k] = rest.join("=");
            }
          }
          cfg.mcpServers.marshai = {
            type: "stdio",
            command: cmdArg,
            args: args.slice(sep + 2),
            env,
          };
          fs.writeFileSync(customClaudeJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        return { code: 1 };
      }),
    });
    expect(rollbackReport.ok).toBe(false);
    expect(rollbackReport.hosts[0]?.status).toBe("error");
    expect(rollbackReport.hosts[0]?.message).toContain("restored previous registration");
    const restoredJson = JSON.parse(fs.readFileSync(customClaudeJson, "utf8")) as any;
    expect(restoredJson.mcpServers.marshai).toEqual({
      type: "stdio",
      command: "/old-node",
      args: ["/old/index.js"],
      env: { CUSTOM_TOKEN: "keep-me" },
    });
    expect(rollbackReport.skills.some((s) => s.target === path.join(customClaudeDir, "skills", "marshai"))).toBe(true);

    // 4. Cursor envFile + stale type: "http" + MARSHAI_HOME propagation across Cursor, Codex, Claude
    const customMarshaiHome = path.join(base, "custom-marshai-home");
    const cursorCfgPath = path.join(homeDir, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorCfgPath), { recursive: true });
    fs.writeFileSync(
      cursorCfgPath,
      JSON.stringify({
        mcpServers: {
          marshai: {
            type: "http",
            url: "https://old.example/mcp",
            envFile: "/custom/host.env",
            env: { EXTRA: "1" },
          },
        },
      })
    );

    let codexMcp: {
      command: string;
      args: string[];
      env: Record<string, string>;
    } | null = null;
    const propSpawn = createFakeCliSpawnFn((cmd, args) => {
      const tool = path.basename(cmd);
      if (tool === "codex") {
        if (args[1] === "get") {
          if (!codexMcp) {
            return { code: 1, stderr: "No MCP server named 'marshai' found.\n" };
          }
          return {
            code: 0,
            stdout: `${JSON.stringify({ name: "marshai", enabled: true, transport: { type: "stdio", ...codexMcp } })}\n`,
          };
        }
        if (args[1] === "add") {
          const sep = args.indexOf("--");
          const env: Record<string, string> = {};
          for (let i = 0; i < sep; i++) {
            if (args[i] === "--env" && args[i + 1]) {
              const [k, ...rest] = args[i + 1].split("=");
              env[k] = rest.join("=");
            }
          }
          codexMcp = { command: args[sep + 1], args: args.slice(sep + 2), env };
          return { code: 0 };
        }
        return { code: 1 };
      }
      if (tool === "claude") {
        if (args[1] === "remove") {
          const cfg = JSON.parse(fs.readFileSync(customClaudeJson, "utf8"));
          delete cfg.mcpServers.marshai;
          fs.writeFileSync(customClaudeJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        if (args[1] === "add") {
          const sep = args.indexOf("--");
          const cfg = JSON.parse(fs.readFileSync(customClaudeJson, "utf8"));
          const env: Record<string, string> = {};
          for (let i = 0; i < sep; i++) {
            if (args[i] === "-e" && args[i + 1]) {
              const [k, ...rest] = args[i + 1].split("=");
              env[k] = rest.join("=");
            }
          }
          cfg.mcpServers.marshai = {
            type: "stdio",
            command: args[sep + 1],
            args: args.slice(sep + 2),
            env,
          };
          fs.writeFileSync(customClaudeJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        return { code: 1 };
      }
      return { code: 1 };
    });

    const propEnv = {
      PATH: binDir,
      MARSHAI_HOME: customMarshaiHome,
      CLAUDE_CONFIG_DIR: customClaudeDir,
    };
    const propReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["cursor", "codex", "claude", "opencode"],
      nodePath: "/ok-node",
      env: propEnv,
      skipSkill: true,
      skipDoctor: true,
      spawnFn: propSpawn,
    });
    expect(propReport.ok).toBe(true);
    const cursorSaved = JSON.parse(fs.readFileSync(cursorCfgPath, "utf8")) as any;
    expect(cursorSaved.mcpServers.marshai).toEqual({
      command: "/ok-node",
      args: [entrypoint],
      envFile: "/custom/host.env",
      env: { EXTRA: "1", MARSHAI_HOST: "cursor", MARSHAI_HOME: customMarshaiHome },
    });
    const opencodeSaved = JSON.parse(
      fs.readFileSync(path.join(homeDir, ".config", "opencode", "opencode.json"), "utf8")
    ) as any;
    expect(opencodeSaved.mcp.marshai).toEqual({
      type: "local",
      command: ["/ok-node", entrypoint],
      enabled: true,
      environment: { MARSHAI_HOST: "opencode", MARSHAI_HOME: customMarshaiHome },
    });
    const claudeSaved = JSON.parse(fs.readFileSync(customClaudeJson, "utf8")) as any;
    expect(claudeSaved.mcpServers.marshai.env).toEqual({
      CUSTOM_TOKEN: "keep-me",
      MARSHAI_HOST: "claude",
      MARSHAI_HOME: customMarshaiHome,
    });
    expect(codexMcp?.env).toEqual({ MARSHAI_HOST: "codex", MARSHAI_HOME: customMarshaiHome });

    // Second run stays unchanged across Cursor, Codex, Claude, and OpenCode
    const propRepeat = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["cursor", "codex", "claude", "opencode"],
      nodePath: "/ok-node",
      env: propEnv,
      skipSkill: true,
      skipDoctor: true,
      spawnFn: propSpawn,
    });
    expect(propRepeat.ok).toBe(true);
    expect(propRepeat.hosts.map((h) => h.status)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
      "unchanged",
    ]);

    // 5. Missing built dist/index.js check fails before touching config/hosts
    const unbuiltPkg = path.join(base, "unbuilt");
    const homeUnbuilt = path.join(base, "home-unbuilt");
    fs.mkdirSync(path.join(unbuiltPkg, "skills", "marshai"), { recursive: true });
    const unbuiltReport = await runSetup({
      homeDir: homeUnbuilt,
      packageRoot: unbuiltPkg,
      env: { PATH: "" },
      skipDoctor: true,
    });
    expect(unbuiltReport.ok).toBe(false);
    expect(unbuiltReport.error).toMatch(/pnpm build/);
    expect(unbuiltReport.config.status).toBe("skipped");
    expect(fs.existsSync(path.join(homeUnbuilt, ".config", "marshai"))).toBe(false);

    // 6. Windows PATHEXT lookup skips extensionless npm shell shim in favor of .cmd/.exe and wraps .cmd for win32 spawn
    const winBin = path.join(base, "winbin");
    fs.mkdirSync(winBin, { recursive: true });
    makeExecutable(path.join(winBin, "codex"), "#!/bin/sh\n");
    const codexCmd = path.join(winBin, "codex.cmd");
    fs.writeFileSync(codexCmd, "@echo off\r\n", { mode: 0o644 });
    const claudeExe = path.join(winBin, "claude.exe");
    fs.writeFileSync(claudeExe, "", { mode: 0o644 });
    expect(
      findExecutableInPath("codex", { PATH: winBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" })
    ).toBe(codexCmd);
    expect(
      findExecutableInPath("claude", { PATH: winBin, PATHEXT: ".EXE;.CMD" })
    ).toBe(claudeExe);
    expect(
      buildHostCliInvocation(
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        [
          "mcp",
          "add",
          "--env",
          "CACHE=%USERPROFILE%\\cache",
          "marshai",
          "--",
          "C:\\Program Files\\node.exe",
          "C:\\marshai\\dist\\index.js",
        ],
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        "win32"
      )
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        '"C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd mcp add --env "CACHE="^%"USERPROFILE"^%"\\cache" marshai -- "C:\\Program Files\\node.exe" C:\\marshai\\dist\\index.js"',
      ],
      windowsVerbatimArguments: true,
    });

    // 7. Strategy setup sync, --strategy none, --skip-strategy, and invalid --strategy handling
    const stratHome = path.join(base, "strat-home");
    const stratPkg = createFakePackageRoot(path.join(base, "strat-pkg"));
    fs.mkdirSync(path.join(stratPkg.packageRoot, "strategies", "edd"), { recursive: true });
    fs.writeFileSync(
      path.join(stratPkg.packageRoot, "strategies", "edd", "STRATEGY.md"),
      "# Strategy v1\n",
      "utf8"
    );
    const stratApplied = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "edd",
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(stratApplied.ok).toBe(true);
    expect(stratApplied.strategy).toMatchObject({
      name: "edd",
      definition_status: "created",
      workspace_status: "created",
    });

    const stratNone = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "none",
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(stratNone.ok).toBe(true);
    expect(stratNone.config.strategy).toBe("none");
    expect(stratNone.strategy?.definition_status).toBe("skipped");

    const stratSkipped = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
    });
    expect(stratSkipped.ok).toBe(true);
    expect(stratSkipped.strategy).toBeUndefined();

    const stratBad = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "../escape",
      dryRun: true,
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
    });
    expect(stratBad.ok).toBe(false);
    expect(stratBad.config.status).toBe("error");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
