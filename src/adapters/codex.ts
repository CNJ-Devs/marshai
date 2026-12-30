import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMarshaiHome } from "../config.js";
import { assertSafeLegionDir } from "../legion/store.js";
import { codexAdapter } from "exogent/adapters";
import { CliAdapter, splitExtras, takeOption, type CliContext } from "./cli.js";
import { readBoundedTextFile } from "../ui/safe-fs.js";
import type {
  AdapterHealth,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ParsedStdoutEvent,
  RunRequest,
  TaskPaths,
} from "../types.js";
import { checkLoginStatus } from "./healthcheck.js";
import {
  parseJsonRecord,
  jsonRecords,
  extractThreadFields,
  parseOutputFile,
  readErrorString,
} from "./parse.js";

type CodexRunRequest = RunRequest & {
  env?: NodeJS.ProcessEnv;
  legionContext?: { legionId: string };
};

// Passing raw extras to Exogent would also strip unrelated model and sandbox
// settings. Only model_reasoning_effort is a singleton in MarshAI's -c options.
function codexExtras(extra: readonly string[], effort?: string): [string[], string[]] {
  if (!effort) return splitExtras(extra);
  const kept: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    // A paired -c consumes even a flag-like value before looking for the tail.
    if (arg === "--") return [kept, extra.slice(i)];
    const pair = arg === "-c" || arg === "--config";
    const value = pair ? extra[i + 1] : /^(?:--config=|-c=?)(.+)$/.exec(arg)?.[1];
    if (value && /^\s*(?:"model_reasoning_effort"|'model_reasoning_effort'|model_reasoning_effort)\s*=/.test(value)) {
      if (pair) i++;
      continue;
    }
    kept.push(arg);
    if (pair && i + 1 < extra.length) kept.push(extra[++i]);
  }
  return [kept, []];
}

function gitLine(file: string): string {
  const data = readBoundedTextFile(file, 8192);
  if (!data || data.truncated) return "";
  return /^([^\0\r\n]+)(?:\r?\n)?$/.exec(data.text)?.[1] ?? "";
}

function gitPath(base: string, value: string): string | undefined {
  if (!value) return undefined;
  // Preserve ".." until the filesystem has resolved any preceding symlinks.
  const raw = path.isAbsolute(value) ? value : base + path.sep + value;
  const resolved = path.resolve(raw);
  return fs.realpathSync.native(raw) === resolved ? resolved : undefined;
}

function worktreeWriteDirs(cwd: string): string[] {
  try {
    const root = fs.realpathSync.native(cwd);
    const marker = path.join(root, ".git");
    const pointer = /^gitdir: (.+)$/.exec(gitLine(marker))?.[1];
    const gitDir = pointer && gitPath(root, pointer);
    if (!gitDir) return [];
    const worktrees = path.dirname(gitDir);
    const common = path.dirname(worktrees);
    if (path.basename(common) !== ".git" || path.basename(worktrees) !== "worktrees" ||
        gitPath(gitDir, gitLine(path.join(gitDir, "commondir"))) !== common ||
        gitPath(gitDir, gitLine(path.join(gitDir, "gitdir"))) !== marker) return [];

    // Detached commits write HEAD locally. Branch lockfiles and reflogs live in the shared repository.
    const dirs = [gitDir, path.join(common, "objects")];
    const head = gitLine(path.join(gitDir, "HEAD"));
    const ref = /^ref: (refs\/heads\/[^\s\\:]+)$/.exec(head)?.[1];
    if (ref && !ref.includes("/.") && !ref.includes("//") && !ref.endsWith("/")) {
      const parent = path.dirname(ref);
      dirs.push(path.join(common, parent));
      const logs = path.join(common, "logs", parent);
      if (fs.existsSync(logs)) dirs.push(logs);
    } else if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return [];
    return dirs.every(dir => fs.realpathSync.native(dir) === dir && fs.statSync(dir).isDirectory())
      ? dirs : [];
  } catch {
    return [];
  }
}

function legionWriteDirs(req: CodexRunRequest, profile: ExecutorProfileConfig, paths: TaskPaths): string[] {
  // TaskRunner injects the child environment after building the spec. Only its task-bound prefix is authoritative.
  const header = /^\[MarshAI Executor Context: role=executor, task_id=([^,\r\n]+), executor=[^,\r\n]+, depth=\d+, legion_id=([^,\r\n]+), member=@/.exec(req.prompt);
  const tasks = path.dirname(paths.taskDir);
  const fromRunner = header && header[1] === path.basename(paths.taskDir) && path.basename(tasks) === "tasks";
  const id = req.legionContext?.legionId ?? req.env?.MARSHAI_LEGION_ID ??
    (fromRunner ? header[2] : profile.env?.MARSHAI_LEGION_ID);
  if (!id) return [];
  try {
    const home = path.resolve(req.env?.MARSHAI_HOME || profile.env?.MARSHAI_HOME ||
      (fromRunner ? path.dirname(tasks) : getMarshaiHome()));
    if (!fs.lstatSync(home).isDirectory()) return [];
    const { legionDir } = assertSafeLegionDir(id, home);
    const real = fs.realpathSync.native(legionDir);
    return real === path.join(fs.realpathSync.native(home), "legions", id) ? [real] : [];
  } catch {
    return [];
  }
}

function workspaceFlags(req: CodexRunRequest, profile: ExecutorProfileConfig, paths: TaskPaths): string[] {
  const dirs = new Set([...worktreeWriteDirs(req.cwd), ...legionWriteDirs(req, profile, paths)]);
  const extra = profile.extraArgs ?? [];
  for (let i = 0; i < extra.length && extra[i] !== "--"; i++) {
    const arg = extra[i];
    const dir = arg === "--add-dir" ? extra[i + 1] : arg.match(/^--add-dir=(.+)$/)?.[1];
    if (dir && dirs.size) {
      try {
        dirs.delete(fs.realpathSync.native(path.resolve(req.cwd, dir)));
      } catch {
        // Leave nonexistent user-supplied paths for the CLI to diagnose.
      }
    }
  }
  return [...dirs].flatMap(dir => ["--add-dir", dir]);
}

function readReviewModel(env: NodeJS.ProcessEnv): string | undefined {
  const codexHome =
    env.CODEX_HOME || process.env.CODEX_HOME || path.join(env.HOME || process.env.HOME || os.homedir(), ".codex");
  let config: string;
  try {
    config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  // Ignore comments and multiline strings (e.g. developer_instructions)
  // without interpreting their contents as keys or table headers.
  const literalsAndComments = /#.*|"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g;
  const settings = config.replace(literalsAndComments, (token) => {
    if (token.startsWith("#")) return "";
    if (token.startsWith('"""') || token.startsWith("'''")) return '""';
    return token;
  });
  for (const line of settings.split(/\r?\n/)) {
    if (line.trimStart().startsWith("[")) {
      break;
    }
    const match = /^\s*(?:review_model|"review_model"|'review_model')\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(line);
    if (match) {
      return match[1] ?? match[2];
    }
  }
  return undefined;
}

const CODEX_LOG_TAIL_BYTES = 512 * 1024;

function readLogTailText(logPath: string, maxBytes = CODEX_LOG_TAIL_BYTES): string | null {
  if (!logPath) return null;
  try {
    const stat = fs.statSync(logPath);
    if (stat.size <= 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    const fd = fs.openSync(logPath, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return null;
  }
}

export class CodexAdapter extends CliAdapter<CodexRunRequest> {
  readonly kind = "codex" as const;

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkLoginStatus(this.kind, profile, this.spawnFn);
  }

  protected reviewModel = readReviewModel;

  protected invocation(ctx: CliContext) {
    const native = codexAdapter.buildInvocation(ctx);
    const args = [...native.args];
    const suffix = args.splice(ctx.sessionId ? -2 : -1);
    // The native builder guards a dash-prefixed resume ID with its own terminator.
    if (ctx.sessionId?.startsWith("-")) args.pop();
    const sandbox = takeOption(args, "-s");
    const schema = takeOption(args, "--output-schema");
    const model = takeOption(args, "-m");
    const effort = ctx.effort ? takeOption(args, "-c") : [];
    const [extra, tail] = codexExtras(ctx.extraArgs, ctx.effort);
    args.splice(args.indexOf("--json") + 1, 0, "-o", ctx.paths.outputPath, ...schema, ...model);
    if (ctx.skipGitRepoCheck) args.push("--skip-git-repo-check");
    args.push(...extra, ...effort, ...tail);
    // Resume inherits its sandbox. Review wrappers expect -s immediately before stdin.
    if (ctx.review) args.push(...sandbox);
    else if (!ctx.sessionId) {
      const grants = ctx.sandbox === "workspace-write"
        ? workspaceFlags(ctx.request, ctx.executorProfile, ctx.paths) : [];
      const end = args.indexOf("--");
      args.splice(end < 0 ? args.length : end, 0, ...grants, ...sandbox);
    }
    return { args: [...args, ...suffix], stdin: native.stdin };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const obj = parseJsonRecord(line);
    return obj ? extractThreadFields(obj, "codex") : {};
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
    logPath?: string;
    stdoutTruncated?: boolean;
  }): ParsedFinalOutput {
    const fileParsed = parseOutputFile(input.outputPath);
    let sessionId: string | undefined;
    let tokensUsed: number | undefined;
    let worktreePath: string | undefined;
    let turnFailedError: string | undefined;
    let streamError: string | undefined;
    let sawTurnCompleted = false;

    const tailText =
      input.stdoutTruncated && input.logPath
        ? readLogTailText(input.logPath)
        : null;
    const scanText = tailText ?? input.stdout;
    const scanningTruncatedHeadOnly = Boolean(input.stdoutTruncated && tailText === null);

    for (const obj of jsonRecords(scanText.split(/\r?\n/))) {
      const lineEv = extractThreadFields(obj, "codex");
      if (lineEv.sessionId) sessionId = lineEv.sessionId;
      if (lineEv.tokensUsed !== undefined) tokensUsed = lineEv.tokensUsed;
      if (lineEv.worktreePath) worktreePath = lineEv.worktreePath;

      const type = typeof obj.type === "string" ? obj.type : undefined;
      if (type === "turn.started") {
        sawTurnCompleted = false;
        turnFailedError = undefined;
        streamError = undefined;
      } else if (type === "turn.completed") {
        sawTurnCompleted = true;
        turnFailedError = undefined;
        streamError = undefined;
      } else if (type === "turn.failed") {
        turnFailedError =
          readErrorString(obj.error) ??
          readErrorString(obj.message) ??
          "Codex turn failed.";
      } else if (type === "error") {
        streamError =
          readErrorString(obj.error) ??
          readErrorString(obj.message) ??
          "Codex stream error.";
      }
    }

    const hasOutputContent = Boolean(fileParsed.result || fileParsed.rawLastMessage);
    const error =
      turnFailedError ??
      (!sawTurnCompleted && !hasOutputContent ? streamError : undefined);

    return {
      ...fileParsed,
      ...(sessionId ? { sessionId } : {}),
      ...(!scanningTruncatedHeadOnly && tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(error ? { error } : {}),
    };
  }
}
