import type {
  AdapterHealth,
  EffortLevel,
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
  loadTaskResultSchemaText,
  parseJsonEnvelopeOutput,
  stripFlagFromExtraArgs,
} from "./parse.js";

const UNSUPPORTED_CLAUDE_EFFORTS = new Set<EffortLevel>(["ultra", "persistent"]);

function assertSupportedClaudeEffort(effort?: EffortLevel): void {
  if (effort && UNSUPPORTED_CLAUDE_EFFORTS.has(effort)) {
    throw new Error(
      `The "claude" adapter does not support effort="${effort}". Supported values: low, medium, high, xhigh, max.`
    );
  }
}

function appendEffortAndExtraArgs(
  args: string[],
  profile: ExecutorProfileConfig,
  effort?: EffortLevel
): void {
  assertSupportedClaudeEffort(effort);
  const { beforeDoubleDash, afterDoubleDash } = profile.extraArgs?.length
    ? stripFlagFromExtraArgs(profile.extraArgs, ["--effort"], Boolean(effort))
    : { beforeDoubleDash: [], afterDoubleDash: [] };
  if (beforeDoubleDash.length) {
    args.push(...beforeDoubleDash);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (afterDoubleDash.length) {
    args.push(...afterDoubleDash);
  }
}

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

export class ClaudeAdapter implements ExecutorAdapter {
  readonly kind = "claude" as const;
  readonly supported = true;
  private readonly customSchemaPath?: string;
  private readonly spawnFn?: SpawnFn;
  private cachedSchemaText?: string;

  constructor(schemaPath?: string, spawnFn?: SpawnFn) {
    this.customSchemaPath = schemaPath;
    this.spawnFn = spawnFn;
  }

  private getSchemaText(): string {
    if (!this.cachedSchemaText) {
      this.cachedSchemaText = loadTaskResultSchemaText(this.customSchemaPath);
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
    if (req.ephemeral) {
      args.push("--no-session-persistence");
    }
    appendEffortAndExtraArgs(args, profile, effort);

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
    const sandbox = req.sandbox ?? profile.sandbox;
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
    if (sandbox) {
      args.push("--permission-mode", mapSandboxToPermissionMode(sandbox));
    }

    if (useSchema) {
      args.push("--json-schema", this.getSchemaText());
    }
    if (model) {
      args.push("--model", model);
    }
    appendEffortAndExtraArgs(args, profile, effort);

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
    const env = buildEnv(profile);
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
    appendEffortAndExtraArgs(args, profile, effort);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env,
      stdin: buildGitReviewPrompt(req, { env, noShell: true, maxInlineBytes: 120_000 }),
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
