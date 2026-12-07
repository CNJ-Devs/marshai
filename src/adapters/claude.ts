import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SandboxMode,
  SpawnFn,
  SpawnSpec,
  TaskPaths,
} from "../types.js";
import {
  checkCliVersion,
  firstNonEmptyLine,
  isAuthFailureText,
  isTransientProbeError,
  runCliProbe,
} from "./healthcheck.js";
import {
  buildGitReviewPrompt,
  getTaskResultSchemaPath,
  loadTaskResultSchemaText,
  parseJsonEnvelopeOutput,
} from "./parse.js";

function mapSandboxToPermissionMode(sandbox: SandboxMode): string {
  switch (sandbox) {
    case "read-only":
      return "plan";
    case "workspace-write":
      return "acceptEdits";
    case "danger-full-access":
      return "bypassPermissions";
  }
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

/** Adapter for Claude Code CLI (`claude -p`). */
export class ClaudeAdapter implements ExecutorAdapter {
  readonly kind = "claude" as const;
  readonly supported = true;
  private readonly schemaPath: string;
  private readonly spawnFn?: SpawnFn;
  private cachedSchemaText?: string;

  constructor(schemaPath = getTaskResultSchemaPath(), spawnFn?: SpawnFn) {
    this.schemaPath = schemaPath;
    this.spawnFn = spawnFn;
  }

  private getSchemaText(): string {
    if (!this.cachedSchemaText) {
      this.cachedSchemaText = loadTaskResultSchemaText(this.schemaPath);
    }
    return this.cachedSchemaText;
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    const ver = await checkCliVersion(profile, ["--version"], this.spawnFn);
    if (ver.status === "unavailable") {
      return ver;
    }

    const probe = await runCliProbe(
      profile.command,
      ["auth", "status"],
      buildEnv(profile),
      5000,
      this.spawnFn
    );
    const combined = `${probe.stdout}\n${probe.stderr}`.trim();

    try {
      const parsed = JSON.parse(probe.stdout.trim()) as {
        loggedIn?: unknown;
        authMethod?: unknown;
      };
      if (parsed.loggedIn === true) {
        const method =
          typeof parsed.authMethod === "string" && parsed.authMethod !== "none"
            ? ` (${parsed.authMethod})`
            : "";
        return {
          status: "ready",
          available: true,
          version: ver.version,
          message: `Authenticated${method}`,
        };
      }
      if (parsed.loggedIn === false) {
        return {
          status: "needs_auth",
          available: false,
          version: ver.version,
          message:
            "Not logged in; run 'claude auth login' or set ANTHROPIC_API_KEY",
        };
      }
    } catch {
      // Fall back to exit code / text heuristics if output is non-JSON.
    }

    const line = firstNonEmptyLine(combined);
    if (probe.exitCode === 0 && !isAuthFailureText(combined)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: line || "Authenticated",
      };
    }

    if (isTransientProbeError(combined, probe.timedOut)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message:
          "CLI installed; auth probe inconclusive (transient network or rate-limit)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message:
        line || "Not logged in; run 'claude auth login' or set ANTHROPIC_API_KEY",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      mapSandboxToPermissionMode(sandbox),
    ];

    if (useSchema) {
      args.push("--json-schema", this.getSchemaText());
    }
    if (model) {
      args.push("--model", model);
    }
    if (effort) {
      args.push("--effort", effort);
    }
    if (req.worktree) {
      args.push("--worktree");
    }
    if (req.ephemeral) {
      args.push("--no-session-persistence");
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "-p",
      "--resume",
      req.sessionId,
      "--output-format",
      "json",
    ];

    if (useSchema) {
      args.push("--json-schema", this.getSchemaText());
    }
    if (model) {
      args.push("--model", model);
    }
    if (effort) {
      args.push("--effort", effort);
    }
    if (req.worktree) {
      args.push("--worktree");
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "plan",
    ];

    if (useSchema) {
      args.push("--json-schema", this.getSchemaText());
    }
    if (model) {
      args.push("--model", model);
    }
    if (effort) {
      args.push("--effort", effort);
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: buildGitReviewPrompt(req),
    };
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput {
    return parseJsonEnvelopeOutput(input.stdout);
  }
}
