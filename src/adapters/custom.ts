import fs from "node:fs";
import { ensureRuntimeSchemaFile } from "../schema.js";
import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ParsedStdoutEvent,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SpawnFn,
  SpawnSpec,
  StructuredTaskResult,
  TaskPaths,
} from "../types.js";
import { checkCliVersion } from "./healthcheck.js";
import {
  buildGitReviewPrompt,
  extractDeniedActions,
  extractExplicitEnvelopeError,
  extractTokensUsed,
  formatDeniedActionsError,
  isStructuredTaskResult,
  parseJsonEnvelopeOutput,
} from "./parse.js";

const PLACEHOLDER_RE = /\{\{\s*(prompt|cwd|model|effort|session_id|output_path|schema_path|sandbox)\s*\}\}/g;

export interface CustomTemplateVars {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  session_id?: string;
  output_path: string;
  schema_path?: string;
  sandbox?: string;
}

/**
 * Safely interpolates template placeholders directly into argv entries without shell evaluation.
 */
export function interpolateArgTemplate(
  template: readonly string[],
  vars: CustomTemplateVars
): { args: string[]; usedPromptPlaceholder: boolean } {
  let usedPromptPlaceholder = false;
  const args = template.map((arg) =>
    arg.replace(PLACEHOLDER_RE, (_match, key: keyof CustomTemplateVars) => {
      if (key === "prompt") {
        usedPromptPlaceholder = true;
      }
      const value = vars[key];
      return typeof value === "string" ? value : "";
    })
  );
  return { args, usedPromptPlaceholder };
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

function readOutputFileIfPresent(outputPath: string): string {
  try {
    if (outputPath && fs.existsSync(outputPath)) {
      return fs.readFileSync(outputPath, "utf8").trim();
    }
  } catch {
    // Fall back to stdout if outputPath cannot be read.
  }
  return "";
}

function extractLineFields(obj: Record<string, unknown>): ParsedStdoutEvent {
  const thread =
    obj.thread && typeof obj.thread === "object"
      ? (obj.thread as Record<string, unknown>)
      : undefined;
  const rawSession =
    obj.session_id ?? obj.thread_id ?? obj.conversation_id ?? thread?.id;
  const sessionId =
    typeof rawSession === "string" && rawSession.length > 0
      ? rawSession
      : undefined;

  const worktreeObj =
    obj.worktree && typeof obj.worktree === "object"
      ? (obj.worktree as Record<string, unknown>)
      : undefined;
  const rawWorktree =
    obj.worktree_path ?? obj.worktreePath ?? worktreeObj?.path ?? thread?.worktree_path;
  const worktreePath =
    typeof rawWorktree === "string" && rawWorktree.length > 0
      ? rawWorktree
      : undefined;

  const tokensUsed = extractTokensUsed(obj.usage);
  return { sessionId, tokensUsed, worktreePath };
}

function parseJsonlFinalOutput(rawText: string): ParsedFinalOutput {
  let sessionId: string | undefined;
  let tokensUsed: number | undefined;
  let worktreePath: string | undefined;
  let result: StructuredTaskResult | undefined;
  let lastMessage: string | undefined;
  const deniedActions: string[] = [];
  let error: string | undefined;
  let sawTerminalSuccess = false;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const fields = extractLineFields(obj);
    if (fields.sessionId) sessionId = fields.sessionId;
    if (fields.tokensUsed !== undefined) tokensUsed = fields.tokensUsed;
    if (fields.worktreePath) worktreePath = fields.worktreePath;

    for (const label of extractDeniedActions(obj)) {
      if (!deniedActions.includes(label)) {
        deniedActions.push(label);
      }
    }

    if (isStructuredTaskResult(obj.structured_output)) {
      result = obj.structured_output;
    } else if (isStructuredTaskResult(obj)) {
      result = obj;
    }

    let currentLineText: string | undefined;
    const msgCandidates = [obj.result, obj.response, obj.text, obj.message];
    for (const c of msgCandidates) {
      if (typeof c === "string" && c.trim().length > 0) {
        currentLineText = c.trim();
        lastMessage = currentLineText;
        break;
      }
    }
    const item =
      obj.item && typeof obj.item === "object"
        ? (obj.item as Record<string, unknown>)
        : undefined;
    if (
      item &&
      typeof item.text === "string" &&
      item.text.trim().length > 0 &&
      (item.type === "agent_message" || item.type === "message")
    ) {
      lastMessage = item.text.trim();
    }

    const type = typeof obj.type === "string" ? obj.type : undefined;
    if (type === "turn.started") {
      sawTerminalSuccess = false;
    } else if (type === "turn.completed") {
      sawTerminalSuccess = true;
      error = undefined;
    } else if (type === "result") {
      const envErr = extractExplicitEnvelopeError(obj, currentLineText);
      if (envErr) {
        error = envErr;
        sawTerminalSuccess = false;
      } else {
        error = undefined;
        sawTerminalSuccess = true;
      }
    } else if (
      type === "tool_call" ||
      type === "tool_result" ||
      type === "tool_use" ||
      type === "item.started" ||
      type === "item.updated" ||
      type === "item.completed" ||
      type === "user" ||
      type === "system"
    ) {
      // Intermediate tool/item failures may recover in later turns.
      continue;
    } else if (type === "error" || type === "turn.failed") {
      error = extractExplicitEnvelopeError(obj, currentLineText);
      sawTerminalSuccess = false;
    } else if (!sawTerminalSuccess) {
      const envErr = extractExplicitEnvelopeError(obj, currentLineText);
      if (envErr) {
        error = envErr;
      }
    }
  }

  if (!result && lastMessage) {
    try {
      const inner: unknown = JSON.parse(lastMessage);
      if (isStructuredTaskResult(inner)) {
        result = inner;
      }
    } catch {
      // Keep plain text lastMessage.
    }
  }

  if (!error && deniedActions.length > 0 && (!result || result.status === "failed")) {
    error = formatDeniedActionsError(deniedActions);
  }

  return {
    sessionId,
    tokensUsed,
    worktreePath,
    result,
    rawLastMessage: lastMessage ?? (rawText.trim() || undefined),
    error,
  };
}

/**
 * Pluggable generic CLI adapter configured declaratively via `config.json`.
 */
export class CustomAdapter implements ExecutorAdapter {
  readonly kind = "custom" as const;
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
    const args = profile.healthcheckArgs ?? ["--version"];
    return checkCliVersion(profile, args, this.spawnFn);
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    const useOutputSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : undefined;
    const template = profile.runArgs ?? profile.extraArgs ?? [];
    const { args, usedPromptPlaceholder } = interpolateArgTemplate(template, {
      prompt: req.prompt,
      cwd: req.cwd,
      model: req.model ?? profile.model,
      effort: req.effort ?? profile.effort,
      output_path: paths.outputPath,
      schema_path: schemaPath,
      sandbox: req.sandbox ?? profile.sandbox ?? "workspace-write",
    });
    const finalArgs =
      profile.runArgs && profile.extraArgs?.length
        ? [...args, ...profile.extraArgs]
        : args;
    const shouldPipeStdin = profile.stdinPrompt ?? !usedPromptPlaceholder;

    return {
      command: profile.command,
      args: finalArgs,
      cwd: req.cwd,
      env: buildEnv(profile),
      ...(shouldPipeStdin ? { stdin: req.prompt } : {}),
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    if (!profile.resumeArgs?.length) {
      throw new Error(
        `Custom adapter profile "${profile.command}" does not define "resumeArgs"; configure resumeArgs with {{session_id}} to support session resume.`
      );
    }
    const useOutputSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : undefined;
    const { args, usedPromptPlaceholder } = interpolateArgTemplate(profile.resumeArgs, {
      prompt: req.prompt,
      cwd: req.cwd,
      model: req.model ?? profile.model,
      effort: req.effort ?? profile.effort,
      session_id: req.sessionId,
      output_path: paths.outputPath,
      schema_path: schemaPath,
      sandbox: req.sandbox ?? profile.sandbox ?? "workspace-write",
    });
    const shouldPipeStdin = profile.stdinPrompt ?? !usedPromptPlaceholder;

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      ...(shouldPipeStdin ? { stdin: req.prompt } : {}),
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    const env = buildEnv(profile);
    const prompt = buildGitReviewPrompt(req, { env });
    const useOutputSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : undefined;
    const template = profile.reviewArgs ?? profile.runArgs ?? profile.extraArgs ?? [];
    const { args, usedPromptPlaceholder } = interpolateArgTemplate(template, {
      prompt,
      cwd: req.cwd,
      model: req.model ?? profile.model,
      effort: req.effort ?? profile.effort,
      output_path: paths.outputPath,
      schema_path: schemaPath,
      sandbox: "read-only",
    });
    const shouldPipeStdin = profile.stdinPrompt ?? !usedPromptPlaceholder;

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env,
      ...(shouldPipeStdin ? { stdin: prompt } : {}),
    };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      return extractLineFields(parsed as Record<string, unknown>);
    } catch {
      return {};
    }
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput {
    const fileText = readOutputFileIfPresent(input.outputPath);
    const raw = fileText || input.stdout.trim();
    if (!raw) {
      return {};
    }

    // Try JSON envelope first if it looks like a single JSON object.
    if (raw.startsWith("{") && !raw.includes("\n{")) {
      const envParsed = parseJsonEnvelopeOutput(raw);
      if (
        envParsed.result ||
        envParsed.sessionId ||
        envParsed.tokensUsed !== undefined ||
        envParsed.error
      ) {
        return envParsed;
      }
    }

    // Check JSONL if multi-line JSON objects are present.
    if (raw.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).length >= 2) {
      return parseJsonlFinalOutput(raw);
    }

    return { rawLastMessage: raw };
  }
}
