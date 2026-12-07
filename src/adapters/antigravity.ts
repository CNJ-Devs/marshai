import { ensureRuntimeSchemaFile } from "../schema.js";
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
  parseJsonEnvelopeOutput,
} from "./parse.js";

function mapSandboxToAgyMode(sandbox: SandboxMode): string {
  switch (sandbox) {
    case "read-only":
      return "plan";
    case "workspace-write":
      return "accept-edits";
    case "danger-full-access":
      return "auto";
  }
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

/** Adapter for Antigravity CLI (`agy -p`). */
export class AntigravityAdapter implements ExecutorAdapter {
  readonly kind = "antigravity" as const;
  readonly supported = true;
  private readonly customSchemaPath?: string;
  private readonly spawnFn?: SpawnFn;

  constructor(schemaPath?: string, spawnFn?: SpawnFn) {
    this.customSchemaPath = schemaPath;
    this.spawnFn = spawnFn;
  }

  private resolveSchemaPath(paths: TaskPaths): string {
    return this.customSchemaPath ?? paths.schemaPath ?? ensureRuntimeSchemaFile();
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    const ver = await checkCliVersion(profile, ["--version"], this.spawnFn);
    if (ver.status === "unavailable") {
      return ver;
    }

    const probe = await runCliProbe(
      profile.command,
      ["usage", "--json"],
      buildEnv(profile),
      5000,
      this.spawnFn
    );
    const combined = `${probe.stdout}\n${probe.stderr}`.trim();
    const line = firstNonEmptyLine(combined);

    if (probe.exitCode === 0 && !isAuthFailureText(combined)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: "Authenticated",
      };
    }

    if (isAuthFailureText(combined)) {
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: line || "Not authenticated; sign in via Antigravity",
      };
    }

    if (isTransientProbeError(combined, probe.timedOut)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message:
          "CLI installed; auth probe inconclusive (offline or rate-limited)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message: line || "Antigravity CLI needs authentication",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    if (req.worktree) {
      throw new Error(
        'The "antigravity" adapter does not support "worktree: true" (agy CLI has no --worktree flag). Omit worktree or use "codex" or "claude".'
      );
    }
    if (req.ephemeral) {
      throw new Error(
        'The "antigravity" adapter does not support "ephemeral: true" (agy CLI has no no-session-persistence flag). Omit ephemeral or use "codex" or "claude".'
      );
    }

    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "--mode",
      mapSandboxToAgyMode(sandbox),
      "--output-format",
      "json",
    ];

    if (useSchema) {
      args.push("--json-schema", this.resolveSchemaPath(paths));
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
    args.push("-p", req.prompt);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    if (req.worktree) {
      throw new Error(
        'The "antigravity" adapter does not support "worktree: true" (agy CLI has no --worktree flag). Omit worktree or use "codex" or "claude".'
      );
    }

    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "--resume",
      req.sessionId,
      "--output-format",
      "json",
    ];

    if (useSchema) {
      args.push("--json-schema", this.resolveSchemaPath(paths));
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
    args.push("-p", req.prompt);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = ["--mode", "plan", "--output-format", "json"];

    if (useSchema) {
      args.push("--json-schema", this.resolveSchemaPath(paths));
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
    args.push("-p", buildGitReviewPrompt(req));

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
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
