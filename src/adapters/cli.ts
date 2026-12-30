import { getBuiltinAdapter, type CliInvocation, type InvocationContext } from "exogent/adapters";
import { prepareIsolatedProfile } from "exogent/isolation";
import { isolationConfig } from "../config.js";
import { isolationKind } from "../isolation.js";
import { composeFlags, resolveFlag } from "exogent/core";
import { ensureRuntimeSchemaFile, TASK_RESULT_SCHEMA } from "../schema.js";
import type {
  AdapterHealth, AdapterKind, ExecutorAdapter, ExecutorProfileConfig, ResumeRequest, ReviewRequest,
  RunRequest, SpawnFn, SpawnSpec, TaskPaths,
} from "../types.js";
import { appendStructuredSuffix, buildGitReviewPrompt } from "./parse.js";

export function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  if (profile.trustProfile === "isolated-app") {
    return prepareIsolatedProfile(isolationConfig(profile), isolationKind(profile), profile.env).env;
  }
  return { ...process.env, ...profile.env };
}

export function splitExtras(args: readonly string[] = []): [string[], string[]] {
  const end = args.indexOf("--");
  return end < 0 ? [args.slice(), []] : [args.slice(0, end), args.slice(end)];
}

// Work only on generated options. Exogent binds dash-prefixed values to
// their switch, while MarshAI wrappers receive separate argv entries.
export function takeOption(args: string[], name: string): string[] {
  const index = args.indexOf(name);
  if (index >= 0) return args.splice(index, 2);
  const prefix = name.startsWith("--") ? name + "=" : name;
  const bound = args.findIndex(arg => arg.startsWith(prefix + "-"));
  return bound < 0 ? [] : [name, args.splice(bound, 1)[0].slice(prefix.length)];
}

export function withEffort(
  extra: readonly string[],
  override: string[],
  positionals: readonly string[] = []
): string[] {
  const [flag] = override;
  if (!flag) return composeFlags(extra, [], [], positionals);
  // Even a malformed pair consumed the next profile token before the terminator.
  const [before, tail] = splitExtras(extra);
  const options: string[] = [];
  for (let i = 0; i < before.length; i++) {
    options.push(before[i] === flag ? flag + "=" + (before[++i] ?? "") : before[i]);
  }
  return composeFlags([...options, ...tail], override, [{ names: [flag], takesValue: true }], positionals);
}

export interface CliContext extends InvocationContext {
  executorProfile: ExecutorProfileConfig;
  extraArgs: readonly string[];
  review: boolean;
  inheritSandbox: boolean;
  skipGitRepoCheck: boolean;
  paths: TaskPaths;
  request: RunRequest | ResumeRequest;
}

// Profile extras are opaque except for effort overrides. Feeding them to a
// native builder would also deduplicate user-supplied model and sandbox flags.
export abstract class CliAdapter<Run extends RunRequest = RunRequest> implements ExecutorAdapter {
  abstract readonly kind: Exclude<AdapterKind, "custom" | "acp">;
  readonly supported = true;

  constructor(protected readonly customSchemaPath?: string, protected readonly spawnFn?: SpawnFn) {}

  abstract healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth>;
  protected abstract invocation(context: CliContext): CliInvocation;

  buildRunSpec(req: Run, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    return this.build(req, profile, paths);
  }

  buildResumeSpec(req: ResumeRequest, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    return this.build(req, profile, paths);
  }

  protected reviewModel(_env: NodeJS.ProcessEnv): string | undefined {
    return undefined;
  }

  buildReviewSpec(req: ReviewRequest, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    const env = buildEnv(profile);
    const prompt = buildGitReviewPrompt(req, {
      env, noShell: this.kind !== "codex", maxInlineBytes: this.kind === "claude" ? 120_000 : 48_000,
    });
    return this.build({
      ...req, prompt, sandbox: "read-only", model: req.model ?? profile.model ?? this.reviewModel(env),
    }, profile, paths, true);
  }

  private build(req: RunRequest | ResumeRequest, profile: ExecutorProfileConfig, paths: TaskPaths, review = false): SpawnSpec {
    const { capabilities } = getBuiltinAdapter(this.kind);
    const sessionId = "sessionId" in req ? req.sessionId : undefined;
    const ephemeral = "ephemeral" in req && !!req.ephemeral;
    if (ephemeral && !capabilities.ephemeral) {
      const reason = this.kind === "opencode" ? "opencode CLI always persists sessions"
        : (this.kind === "antigravity" ? "agy" : "cursor-agent") + " CLI has no no-session-persistence flag";
      throw new Error(`The "${this.kind}" adapter does not support "ephemeral: true" (${reason}). Omit ephemeral or use "codex" or "claude".`);
    }
    const effort = req.effort ?? profile.effort;
    if (effort && this.kind !== "opencode" && this.kind !== "cursor" && !capabilities.supportedEfforts.includes(effort)) {
      const supported = capabilities.supportedEfforts.filter(value => value !== "none");
      throw new Error(`The "${this.kind}" adapter does not support effort="${effort}". Supported values: ${supported.join(", ")}.`);
    }
    const useSchema = resolveFlag(req.useOutputSchema, profile.useOutputSchema, true);
    const turn: InvocationContext["turn"] = {
      turnId: paths.taskDir,
      prompt: appendStructuredSuffix(req.prompt, useSchema && !capabilities.outputSchema),
    };
    if (useSchema && capabilities.outputSchema) turn.outputSchema = TASK_RESULT_SCHEMA;
    const invocation = this.invocation({
      cwd: req.cwd, turn, sessionId, ephemeral, effort, review,
      model: req.model ?? profile.model,
      sandbox: resolveFlag(req.sandbox, profile.sandbox, "workspace-write"),
      inheritSandbox: sessionId !== undefined && !req.sandbox && !profile.sandbox,
      skipGitRepoCheck: resolveFlag(req.skipGitRepoCheck, profile.skipGitRepoCheck, false),
      executorProfile: profile, extraArgs: profile.extraArgs ?? [],
      profile: { antigravityCommand: "print", outputFormat: this.kind === "cursor" ? "stream-json" : "json" },
      paths, request: req, isolated: profile.trustProfile === "isolated-app", mcpServers: profile.mcpServers ?? [],
      // Claude accepts inline JSON for --mcp-config. Never persist a mount in the task directory.
      writeJson: (name, value) => name === "mcp" ? JSON.stringify(value)
        : this.customSchemaPath ?? paths.schemaPath ?? ensureRuntimeSchemaFile(),
    });
    return {
      command: profile.command, cwd: req.cwd, env: buildEnv(profile),
      args: [...invocation.args],
      ...(invocation.stdin !== undefined && { stdin: invocation.stdin }),
    };
  }
}
