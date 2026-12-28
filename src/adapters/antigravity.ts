import { ensureRuntimeSchemaFile } from "../schema.js";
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
  parseJsonEnvelopeOutput,
  stripFlagFromExtraArgs,
} from "./parse.js";

const UNSUPPORTED_AGY_EFFORTS = new Set<EffortLevel>(["ultra", "persistent"]);

function assertSupportedAgyEffort(effort?: EffortLevel): void {
  if (effort && UNSUPPORTED_AGY_EFFORTS.has(effort)) {
    throw new Error(
      `The "antigravity" adapter does not support effort="${effort}". Supported values: low, medium, high, xhigh, max.`
    );
  }
}

function appendEffortAndExtraArgs(
  args: string[],
  profile: ExecutorProfileConfig,
  effort?: EffortLevel
): string[] {
  assertSupportedAgyEffort(effort);
  const { beforeDoubleDash, afterDoubleDash } = profile.extraArgs?.length
    ? stripFlagFromExtraArgs(profile.extraArgs, ["--effort"], Boolean(effort))
    : { beforeDoubleDash: [], afterDoubleDash: [] };
  if (beforeDoubleDash.length) {
    args.push(...beforeDoubleDash);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  return afterDoubleDash;
}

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

function summarizeAgyUsagePayload(stdout: string): {
  parsed: boolean;
  status?: string;
  isError: boolean;
  summary?: string;
  errorText?: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { parsed: false, isError: false };
  }
  const tryObject = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let obj = tryObject(trimmed);
  if (!obj) {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i]?.trim();
      if (candidate?.startsWith("{")) {
        obj = tryObject(candidate);
        if (obj) break;
      }
    }
  }
  if (!obj) {
    return { parsed: false, isError: false };
  }

  const status = typeof obj.status === "string" ? obj.status : undefined;
  const hasExplicitError =
    typeof obj.error === "string" && obj.error.trim().length > 0;
  const isError =
    obj.is_error === true || status === "ERROR" || hasExplicitError;
  const errorText =
    typeof obj.error === "string" && obj.error.trim()
      ? obj.error.trim()
      : isError && typeof obj.response === "string" && obj.response.trim()
        ? firstNonEmptyLine(obj.response)
        : undefined;

  let summary: string | undefined;
  if (!isError && typeof obj.response === "string" && obj.response.trim()) {
    const first = firstNonEmptyLine(obj.response);
    if (first) {
      // Condense tab-separated quota table rows (e.g. "Gemini Models\tWeekly Limit Remaining\t72%\t...")
      const cols = first.split("\t").map((c) => c.trim()).filter(Boolean);
      summary =
        cols.length >= 3
          ? `Authenticated (${cols[0]}: ${cols[1]} ${cols[2]})`
          : `Authenticated (${first.slice(0, 80)})`;
    }
  }

  return { parsed: true, status, isError, summary, errorText };
}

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
      8000,
      this.spawnFn
    );
    const combined = `${probe.stdout}\n${probe.stderr}`.trim();
    const line = firstNonEmptyLine(combined);
    const usagePayload = summarizeAgyUsagePayload(probe.stdout);

    if (probe.exitCode === 0 && usagePayload.parsed && !usagePayload.isError) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: usagePayload.summary || "Authenticated",
      };
    }

    const diagnosticText = usagePayload.errorText || combined;
    const diagnosticLine = usagePayload.errorText || line;

    if (probe.exitCode === 0 && !isAuthFailureText(diagnosticText)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: "Authenticated",
      };
    }

    if (isAuthFailureText(diagnosticText)) {
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: diagnosticLine || "Not authenticated; sign in via Antigravity",
      };
    }

    if (isTransientProbeError(diagnosticText, probe.timedOut)) {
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
      message: diagnosticLine || "Antigravity CLI needs authentication",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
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
    const afterDoubleDash = appendEffortAndExtraArgs(args, profile, effort);
    args.push("-p", req.prompt, ...afterDoubleDash);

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
    const sandbox = req.sandbox ?? profile.sandbox;
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [];
    if (sandbox) {
      args.push("--mode", mapSandboxToAgyMode(sandbox));
    }
    args.push("--resume", req.sessionId, "--output-format", "json");

    if (useSchema) {
      args.push("--json-schema", this.resolveSchemaPath(paths));
    }
    if (model) {
      args.push("--model", model);
    }
    const afterDoubleDash = appendEffortAndExtraArgs(args, profile, effort);
    args.push("-p", req.prompt, ...afterDoubleDash);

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
    const env = buildEnv(profile);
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
    const afterDoubleDash = appendEffortAndExtraArgs(args, profile, effort);
    args.push(
      "-p",
      buildGitReviewPrompt(req, { env, noShell: true, maxInlineBytes: 48_000 }),
      ...afterDoubleDash
    );

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env,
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
