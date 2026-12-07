import { fileURLToPath } from "node:url";
import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedStdoutEvent,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SpawnSpec,
  TaskPaths,
} from "../types.js";
import { checkCliVersion } from "./healthcheck.js";

const DEFAULT_SCHEMA_PATH = fileURLToPath(
  new URL("../../schemas/task-result.schema.json", import.meta.url)
);

function buildCommonFlags(
  options: {
    model?: string;
    worktree?: boolean;
    ephemeral?: boolean;
    skipGitRepoCheck?: boolean;
    useOutputSchema?: boolean;
  },
  profile: ExecutorProfileConfig,
  outputPath: string,
  schemaPath: string
): string[] {
  const args: string[] = ["--json", "-o", outputPath];
  const useSchema = options.useOutputSchema ?? profile.useOutputSchema ?? true;
  if (useSchema) {
    args.push("--output-schema", schemaPath);
  }
  const model = options.model ?? profile.model;
  if (model) {
    args.push("-m", model);
  }
  if (options.worktree) {
    args.push("--worktree");
  }
  if (options.ephemeral) {
    args.push("--ephemeral");
  }
  const skipGitCheck = options.skipGitRepoCheck ?? profile.skipGitRepoCheck;
  if (skipGitCheck) {
    args.push("--skip-git-repo-check");
  }
  if (profile.extraArgs?.length) {
    args.push(...profile.extraArgs);
  }
  return args;
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

/** Adapter for OpenAI Codex CLI (`codex exec`, `resume`, `review`). */
export class CodexAdapter implements ExecutorAdapter {
  readonly kind = "codex" as const;
  readonly supported = true;
  private readonly schemaPath: string;

  constructor(schemaPath = DEFAULT_SCHEMA_PATH) {
    this.schemaPath = schemaPath;
  }

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkCliVersion(profile);
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const common = buildCommonFlags(
      {
        model: req.model,
        worktree: req.worktree,
        ephemeral: req.ephemeral,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema: req.useOutputSchema,
      },
      profile,
      paths.outputPath,
      this.schemaPath
    );
    return {
      command: profile.command,
      args: ["exec", ...common, "-s", sandbox, "-"],
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    // `codex exec resume` does not accept `-s` or `-C`; working dir comes from spawn cwd.
    const common = buildCommonFlags(
      {
        model: req.model,
        worktree: req.worktree,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema: req.useOutputSchema,
      },
      profile,
      paths.outputPath,
      this.schemaPath
    );
    return {
      command: profile.command,
      args: ["exec", "resume", ...common, req.sessionId, "-"],
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    // `codex exec review` does not accept `-s` or `-C`.
    const common = buildCommonFlags(
      {
        model: req.model,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema: req.useOutputSchema,
      },
      profile,
      paths.outputPath,
      this.schemaPath
    );
    const args: string[] = ["exec", "review", ...common];

    if (req.base) {
      args.push("--base", req.base);
    } else if (req.commit) {
      args.push("--commit", req.commit);
    } else {
      args.push("--uncommitted");
    }

    if (req.title) {
      args.push("--title", req.title);
    }

    if (req.instructions) {
      args.push("-");
    }

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.instructions,
    };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return {};
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const thread =
        obj.thread && typeof obj.thread === "object"
          ? (obj.thread as Record<string, unknown>)
          : undefined;
      const rawSession =
        obj.thread_id ?? obj.session_id ?? thread?.id ?? undefined;
      const sessionId = typeof rawSession === "string" ? rawSession : undefined;

      let tokensUsed: number | undefined;
      if (obj.usage && typeof obj.usage === "object") {
        const usage = obj.usage as Record<string, unknown>;
        if (typeof usage.total_tokens === "number") {
          tokensUsed = usage.total_tokens;
        } else if (
          typeof usage.input_tokens === "number" ||
          typeof usage.output_tokens === "number"
        ) {
          const input =
            typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
          const output =
            typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
          tokensUsed = input + output;
        }
      }

      return { sessionId, tokensUsed };
    } catch {
      return {};
    }
  }
}
