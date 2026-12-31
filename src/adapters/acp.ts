import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import type { AgentEvent } from "exogent/contracts";
import { assertCapabilities, UnsupportedCapabilityError } from "exogent/core";
import type { SpawnTransport } from "exogent/process";
import {
  createAcpSession, createSession, type CreateSessionOptions, type PermissionRequestHandler,
  type SessionBinding, type SessionTransport,
} from "exogent/session";
import { isolationConfig } from "../config.js";
import { isolationKind } from "../isolation.js";
import { TASK_RESULT_SCHEMA } from "../schema.js";
import { StructuredTaskResultSchema } from "../store.js";
import type {
  ExecutorAdapter, ExecutorProfileConfig, ParsedFinalOutput, ResumeRequest, ReviewRequest,
  RunRequest, SandboxMode, SpawnFn, SpawnSpec,
} from "../types.js";
import { buildEnv, splitExtras } from "./cli.js";
import { checkCliVersion, checkLoginStatus } from "./healthcheck.js";
import { appendStructuredSuffix, buildGitReviewPrompt, tryParseStructuredFromText } from "./parse.js";

export interface SessionHooks {
  onPermissionRequest?: PermissionRequestHandler;
  // ACP permission requests are optional. An embedding host can enforce its own sandbox here.
  transport?: (mode: SandboxMode) => SpawnTransport;
  requestTimeoutMs?: number;
}

interface SessionTurn {
  taskId: string;
  spec: SpawnSpec;
  profile: ExecutorProfileConfig;
  model?: string;
  effort?: string;
  sandbox?: SandboxMode;
  ephemeral?: boolean;
  useOutputSchema?: boolean;
  initialSessionId?: string;
  sessionOwner: { binding?: SessionBinding; accountScope?: string };
}

// The Git exception is consumed by preflight. Only codex exec understands it.
function appServerArgs(args: string[]): string[] {
  const [options, tail] = splitExtras(args);
  const result: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (option === "--skip-git-repo-check") continue;
    result.push(option);
    // Keep option values opaque, including values that happen to look like the exception.
    if (["-c", "--config", "-m", "--model", "-s", "--sandbox", "--output-schema"].includes(option)
        && i + 1 < options.length) result.push(options[++i]);
  }
  return [...result, ...tail];
}

export class SessionAdapter implements ExecutorAdapter {
  readonly supported = true;

  constructor(readonly kind: "acp" | "codex" | "claude") {}

  healthcheck(profile: ExecutorProfileConfig) {
    return this.kind === "acp" ? checkCliVersion(profile, profile.healthcheckArgs) : checkLoginStatus(this.kind, profile);
  }

  buildRunSpec(req: RunRequest, profile: ExecutorProfileConfig): SpawnSpec {
    if (this.kind !== "codex") {
      if (req.ephemeral) throw new UnsupportedCapabilityError("ephemeral");
      if (req.effort ?? profile.effort) throw new UnsupportedCapabilityError("effort");
    }
    const agy = this.kind === "acp" && /^agy(?:\.exe)?$/i.test(path.basename(profile.command));
    const readOnly = this.kind === "acp" && (req.sandbox ?? profile.sandbox) === "read-only";
    const extra = (readOnly && profile.acpReadOnlyArgs) || profile.extraArgs || [];
    const args = this.kind === "codex" ? appServerArgs(extra) : extra;
    return {
      command: profile.command, cwd: req.cwd, env: buildEnv(profile),
      args: agy && args[0] !== "acp" ? ["acp", "--stdio", ...args] : args,
      stdin: appendStructuredSuffix(req.prompt, this.kind !== "codex" && (req.useOutputSchema ?? profile.useOutputSchema ?? true)),
    };
  }

  buildResumeSpec(req: ResumeRequest, profile: ExecutorProfileConfig): SpawnSpec {
    return this.buildRunSpec(req, profile);
  }

  buildReviewSpec(req: ReviewRequest, profile: ExecutorProfileConfig): SpawnSpec {
    const prompt = buildGitReviewPrompt(req, { env: buildEnv(profile), noShell: this.kind !== "codex" });
    return this.buildRunSpec({ ...req, prompt, sandbox: "read-only" }, profile);
  }

  async start(
    turn: SessionTurn,
    hooks: SessionHooks,
    track: (pid: number) => void,
    spawnFn?: SpawnFn,
    signal?: AbortSignal
  ) {
    if (signal?.aborted) {
      throw new Error("Session startup aborted.");
    }
    const { spec, profile, model, sandbox = "workspace-write" } = turn;
    const transport = hooks.transport?.(sandbox);
    if (hooks.transport && typeof transport !== "function") {
      throw new Error("No session transport available for the requested sandbox.");
    }
    // ACP v1 does not mandate a permission request before every write.
    if (this.kind === "acp" && sandbox === "read-only" && !transport && !profile.acpReadOnlyArgs?.length) {
      throw new Error("Read-only ACP requires an external sandbox transport or acpReadOnlyArgs for a command that enforces read-only access.");
    }
    let launched = false;
    let ready!: (child: ChildProcessWithoutNullStreams) => void;
    let failed!: (reason: unknown) => void;
    const startup = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    const isolated = profile.trustProfile === "isolated-app";
    const options: CreateSessionOptions = {
      ...(isolated && { isolation: isolationConfig(profile), profileId: turn.sessionOwner.accountScope }),
      cwd: spec.cwd, sessionId: turn.initialSessionId, resume: turn.sessionOwner.binding,
      // Scope resume to stable profile values, excluding per-task environment and credentials from metadata.
      profile: { command: spec.command, model, sandbox, extraArgs: spec.args, env: profile.env },
      options: {
        executionMode: "session", trustProfile: isolated ? "isolated-app" : transport ? "external-sandbox" : "host-workspace",
        attachMcpServers: profile.mcpServers,
      },
      // ACP's prompt RPC otherwise expires after 30 minutes, and zero means immediate expiry.
      // Use the largest timeout supported by Exogent so the runner owns normal turn deadlines.
      timeoutMs: this.kind === "acp" ? 0x7fffffff : undefined,
      requestTimeoutMs: hooks.requestTimeoutMs,
      onPermissionRequest: hooks.onPermissionRequest,
      spawnTransport: (native, launch) => {
        // Keep Exogent's protocol-specific argv and the runner's exact environment, including deleted Git keys.
        const command = { ...native, clearEnv: true, envOverrides: spec.env };
        const child = transport ? transport(command, launch)
          : spawnFn ? spawnFn(command.command, command.args ?? [], {
              cwd: command.cwd, env: command.envOverrides, detached: true, stdio: "pipe", shell: false,
            }) as ChildProcessWithoutNullStreams
          : launch(command);
        launched = true;
        if (child instanceof ChildProcess) void once(child, "spawn").then(() => ready(child), failed);
        else ready(child);
        try {
          if (child.pid) track(child.pid);
        } catch (error) {
          failed(error);
        }
        return child;
      },
    };
    // A new transport per task also confines agents that keep mounted servers process-wide.
    const agentId = isolated ? isolationKind(profile) : "acp";
    if (this.kind === "acp" && isolated) {
      // Keep native ACP routing for agy so Exogent supplies its managed --app-data-dir.
      if (agentId === "antigravity") options.profile.extraArgs = spec.args.slice(1);
      else options.launch = { command: spec.command, args: spec.args };
    }
    const session = this.kind === "acp"
      ? createAcpSession({ ...options, agentId })
      : createSession(this.kind, options);
    const frame = {
      turnId: turn.taskId, prompt: spec.stdin!, effort: turn.effort, ephemeral: turn.ephemeral,
      outputSchema: this.kind === "codex" && turn.useOutputSchema ? TASK_RESULT_SCHEMA : undefined,
    };
    const onAbort = () => {
      failed(new Error("Session startup aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      assertCapabilities(session.capabilities, frame);
      // sendTurn may wait for a handshake. Publish the child immediately so a stalled setup remains cancellable.
      const submitted = session.sendTurn(frame).then(() => {
        if (!launched) failed(new Error("Session transport could not start. Check the command and arguments."));
      }, failed);
      if (signal?.aborted) {
        throw new Error("Session startup aborted.");
      }
      const child = await startup;
      if (signal?.aborted) {
        throw new Error("Session startup aborted.");
      }
      return { session, submitted, child };
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export class AcpAdapter extends SessionAdapter {
  constructor() { super("acp"); }
}

export async function readSessionTurn(
  { session, submitted }: { session: SessionTransport; submitted: Promise<void> },
  onBinding: (binding: SessionBinding) => void,
  onEvent: (event: AgentEvent) => void,
): Promise<ParsedFinalOutput> {
  const identify = () => {
    if (session.identity && session.binding) onBinding(session.binding);
  };
  // RPC sessions identify on submission. Claude identifies later through the output stream.
  void submitted.then(identify);
  try {
    for await (const event of session) {
      identify();
      onEvent(event);
      if (event.type === "error") return { error: `${session.route?.transport} ${event.error.code}: ${event.error.message}` };
      if (event.type !== "turn_completed") continue;
      const { output, usage } = event;
      // A malformed answer must not make the persisted task unreadable or add private fields to MCP results.
      const result = StructuredTaskResultSchema.safeParse(output && tryParseStructuredFromText(output));
      const { inputTokens, outputTokens } = usage ?? {};
      return {
        rawLastMessage: output,
        result: result.success ? result.data : undefined,
        tokensUsed: inputTokens === undefined && outputTokens === undefined
          ? undefined : (inputTokens ?? 0) + (outputTokens ?? 0),
      };
    }
    return { error: "Session closed without a terminal event." };
  } finally {
    await session.close();
    await submitted;
  }
}
