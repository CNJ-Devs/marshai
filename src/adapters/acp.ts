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
import { TASK_RESULT_SCHEMA } from "../schema.js";
import { StructuredTaskResultSchema } from "../store.js";
import type {
  ExecutorAdapter, ExecutorProfileConfig, ParsedFinalOutput, ResumeRequest, ReviewRequest,
  RunRequest, SandboxMode, SpawnFn, SpawnSpec,
} from "../types.js";
import { buildEnv } from "./cli.js";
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
  model?: string;
  effort?: string;
  sandbox?: SandboxMode;
  ephemeral?: boolean;
  useOutputSchema?: boolean;
  initialSessionId?: string;
  sessionOwner: { binding?: SessionBinding };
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
    const args = profile.extraArgs ?? [];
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

  async start(turn: SessionTurn, hooks: SessionHooks, track: (pid: number) => void, spawnFn?: SpawnFn) {
    const { spec, model, sandbox = "workspace-write" } = turn;
    const transport = hooks.transport?.(sandbox);
    if (hooks.transport && typeof transport !== "function") {
      throw new Error("No session transport available for the requested sandbox.");
    }
    let launched = false;
    let ready!: (child: ChildProcessWithoutNullStreams) => void;
    let failed!: (reason: unknown) => void;
    const startup = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    const options: CreateSessionOptions = {
      cwd: spec.cwd, sessionId: turn.initialSessionId, resume: turn.sessionOwner.binding,
      profile: { command: spec.command, model, sandbox, extraArgs: spec.args },
      options: { executionMode: "session", trustProfile: transport ? "external-sandbox" : "host-workspace" },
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
    const session = this.kind === "acp"
      ? createAcpSession({ ...options, agentId: "acp" })
      : createSession(this.kind, options);
    const frame = {
      turnId: turn.taskId, prompt: spec.stdin!, effort: turn.effort, ephemeral: turn.ephemeral,
      outputSchema: this.kind === "codex" && turn.useOutputSchema ? TASK_RESULT_SCHEMA : undefined,
    };
    try {
      assertCapabilities(session.capabilities, frame);
      // sendTurn may wait for a handshake. Publish the child immediately so a stalled setup remains cancellable.
      const submitted = session.sendTurn(frame).then(() => {
        if (!launched) failed(new Error("Session transport could not start. Check the command and arguments."));
      }, failed);
      return { session, submitted, child: await startup };
    } catch (error) {
      await session.close();
      throw error;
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
