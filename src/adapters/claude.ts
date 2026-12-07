import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SandboxMode,
  SpawnSpec,
  TaskPaths,
} from "../types.js";
import { checkCliVersion } from "./healthcheck.js";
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
  private cachedSchemaText?: string;

  constructor(schemaPath = getTaskResultSchemaPath()) {
    this.schemaPath = schemaPath;
  }

  private getSchemaText(): string {
    if (!this.cachedSchemaText) {
      this.cachedSchemaText = loadTaskResultSchemaText(this.schemaPath);
    }
    return this.cachedSchemaText;
  }

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkCliVersion(profile);
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;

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
