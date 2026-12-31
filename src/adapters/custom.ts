import fs from "node:fs";
import { customAdapter } from "exogent/adapters";
import { buildEnv } from "./cli.js";
import { ensureRuntimeSchemaFile } from "../schema.js";
import type {
  AdapterHealth,
  CustomOutputFormat,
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
  parseJsonRecord,
  parseJsonEnvelopes,
  extractThreadFields,
  extractDeniedActions,
  extractExplicitEnvelopeError,
  formatDeniedActionsError,
  isStructuredTaskResult,
  parseJsonEnvelopeOutput,
  readLogTailText,
  tryParseStructuredFromText,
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
  const native = customAdapter.buildInvocation({
    profile: { runArgs: template }, cwd: vars.cwd,
    turn: { turnId: vars.output_path, prompt: vars.prompt },
    sessionId: template.some(arg => /\{\{\s*session_id\s*\}\}/.test(arg)) ? vars.session_id : undefined,
    model: vars.model, effort: vars.effort, sandbox: "workspace-write", ephemeral: false,
    mcpServers: [], writeJson: () => vars.schema_path ?? "",
  });
  // Expand extended entries from the original template. Substituted prompt
  // text can itself contain placeholders, and schema_file remains literal.
  const args = template.map((arg, index) =>
    /\{\{\s*(output_path|schema_path|sandbox|schema_file)\s*\}\}/.test(arg)
      ? arg.replace(PLACEHOLDER_RE, (_match, key: keyof CustomTemplateVars) => vars[key] ?? "")
      : native.args[index]
  );
  return { args, usedPromptPlaceholder: native.stdin === undefined };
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

function parseJsonlFinalOutput(rawText: string): ParsedFinalOutput {
  let sessionId: string | undefined;
  let tokensUsed: number | undefined;
  let worktreePath: string | undefined;
  let result: StructuredTaskResult | undefined;
  let lastMessage: string | undefined;
  const deniedActions: string[] = [];
  let error: string | undefined;
  let sawTerminalSuccess = false;

  for (const obj of parseJsonEnvelopes(rawText)) {
    const fields = extractThreadFields(obj, "custom");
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
    result = tryParseStructuredFromText(lastMessage);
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

  buildRunSpec(req: RunRequest, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    return this.build(req, profile, paths, profile.runArgs ?? profile.extraArgs ?? [],
      profile.runArgs ? profile.extraArgs : undefined);
  }

  buildResumeSpec(req: ResumeRequest, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    if (!profile.resumeArgs?.length) {
      throw new Error(
        `Custom adapter profile "${profile.command}" does not define "resumeArgs"; configure resumeArgs with {{session_id}} to support session resume.`
      );
    }
    return this.build(req, profile, paths, profile.resumeArgs);
  }

  buildReviewSpec(req: ReviewRequest, profile: ExecutorProfileConfig, paths: TaskPaths): SpawnSpec {
    const prompt = buildGitReviewPrompt(req, { env: buildEnv(profile) });
    return this.build({ ...req, prompt, sandbox: "read-only" }, profile, paths,
      profile.reviewArgs ?? profile.runArgs ?? profile.extraArgs ?? []);
  }

  private build(
    req: RunRequest | ResumeRequest, profile: ExecutorProfileConfig, paths: TaskPaths,
    template: string[], extra: string[] = []
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const { args, usedPromptPlaceholder } = interpolateArgTemplate(template, {
      prompt: req.prompt,
      cwd: req.cwd,
      model: req.model ?? profile.model,
      effort: req.effort ?? profile.effort,
      session_id: "sessionId" in req ? req.sessionId : undefined,
      output_path: paths.outputPath,
      schema_path: useSchema ? this.resolveSchemaPath(paths) : undefined,
      sandbox: req.sandbox ?? profile.sandbox ?? "workspace-write",
    });
    return {
      command: profile.command, args: [...args, ...extra], cwd: req.cwd, env: buildEnv(profile),
      ...((profile.stdinPrompt ?? !usedPromptPlaceholder) && { stdin: req.prompt }),
    };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const obj = parseJsonRecord(line);
    return obj ? extractThreadFields(obj, "custom") : {};
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
    logPath?: string;
    stdoutTruncated?: boolean;
    stdoutTail?: string;
    outputFormat?: CustomOutputFormat;
    profile?: ExecutorProfileConfig;
  }): ParsedFinalOutput {
    const fileText = readOutputFileIfPresent(input.outputPath);
    const logTail =
      !fileText && input.stdoutTruncated && !input.stdoutTail && input.logPath
        ? readLogTailText(input.logPath)
        : null;
    const stdoutSource = logTail ? `${input.stdout}\n${logTail}` : input.stdout;
    const raw = fileText || stdoutSource.trim();
    if (!raw) {
      return {};
    }

    const format = input.outputFormat ?? input.profile?.outputFormat;
    if (format === "text") {
      const structured = tryParseStructuredFromText(raw);
      return structured ? { result: structured, rawLastMessage: raw } : { rawLastMessage: raw };
    }
    if (format === "jsonl") {
      return parseJsonlFinalOutput(raw);
    }
    if (format === "json-envelope") {
      return parseJsonEnvelopeOutput(raw);
    }

    // Auto-detection fallback for legacy custom profiles without explicit outputFormat.
    const envelopes = parseJsonEnvelopes(raw);
    if (envelopes.length === 1) {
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
    if (envelopes.length >= 2) {
      return parseJsonlFinalOutput(raw);
    }

    return { rawLastMessage: raw };
  }
}
