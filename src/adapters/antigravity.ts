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
  private readonly schemaPath: string;

  constructor(schemaPath = getTaskResultSchemaPath()) {
    this.schemaPath = schemaPath;
  }

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkCliVersion(profile);
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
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

    const args: string[] = [
      "--mode",
      mapSandboxToAgyMode(sandbox),
      "--output-format",
      "json",
    ];

    if (useSchema) {
      args.push("--json-schema", this.schemaPath);
    }
    if (model) {
      args.push("--model", model);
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
    _paths: TaskPaths
  ): SpawnSpec {
    if (req.worktree) {
      throw new Error(
        'The "antigravity" adapter does not support "worktree: true" (agy CLI has no --worktree flag). Omit worktree or use "codex" or "claude".'
      );
    }

    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;

    const args: string[] = [
      "--resume",
      req.sessionId,
      "--output-format",
      "json",
    ];

    if (useSchema) {
      args.push("--json-schema", this.schemaPath);
    }
    if (model) {
      args.push("--model", model);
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
    _paths: TaskPaths
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;

    const args: string[] = ["--mode", "plan", "--output-format", "json"];

    if (useSchema) {
      args.push("--json-schema", this.schemaPath);
    }
    if (model) {
      args.push("--model", model);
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
