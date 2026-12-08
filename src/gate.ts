import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getMarshaiHome } from "./config.js";
import type {
  GateWeakeningReport,
  ReviewGateDecision,
  StructuredTaskResult,
  TaskRecord,
} from "./types.js";

export const GATE_CONFIG_FILENAME = ".marshai-gate.json";
export const USER_GATE_POLICY_FILENAME = "gate-policy.json";
export const GATE_POLICY_ENV_VAR = "MARSHAI_GATE_POLICY";
const REPO_BUNDLED_POLICY_REL = "policies/default-gate.json";

export const DEFAULT_BLAST_RADIUS = {
  maxFiles: 5,
  maxChangedLines: 120,
} as const;

const BUNDLED_DEFAULT_POLICY_PATH = path.resolve(
  fileURLToPath(new URL("../policies/default-gate.json", import.meta.url))
);

export const RepoGateConfigSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean().optional(),
  extends: z.enum(["default", "none"]).optional(),
  alwaysRequireReview: z.boolean().optional(),
  protectedPaths: z.array(z.string().min(1)).optional(),
  antiBypassPatterns: z.array(z.string().min(1)).optional(),
  blastRadius: z
    .object({
      maxFiles: z.number().int().min(1).optional(),
      maxChangedLines: z.number().int().min(1).optional(),
    })
    .optional(),
  ratchet: z
    .object({
      testFilePatterns: z.array(z.string().min(1)).optional(),
      gateScriptPatterns: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});

export const BundledGatePolicySchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  alwaysRequireReview: z.boolean(),
  protectedPaths: z.array(z.string().min(1)).min(1),
  antiBypassPatterns: z.array(z.string().min(1)).min(1),
  blastRadius: z.object({
    maxFiles: z.number().int().min(1),
    maxChangedLines: z.number().int().min(1),
  }),
  ratchet: z.object({
    testFilePatterns: z.array(z.string().min(1)).min(1),
    gateScriptPatterns: z.array(z.string().min(1)).min(1),
  }),
});

export type RepoGateConfig = z.infer<typeof RepoGateConfigSchema>;

export interface EffectiveGatePolicy {
  version: 1;
  enabled: boolean;
  alwaysRequireReview: boolean;
  protectedPaths: string[];
  antiBypassPatterns: string[];
  blastRadius: {
    maxFiles: number;
    maxChangedLines: number;
  };
  ratchet: {
    testFilePatterns: string[];
    gateScriptPatterns: string[];
  };
}

export interface UserGatePolicyLoadResult {
  config: RepoGateConfig;
  source: string;
  filePath?: string;
}

export interface PolicyResolutionOptions {
  marshaiHome?: string;
  env?: NodeJS.ProcessEnv;
  bundledPolicyPath?: string;
  baselineUserPolicy?: UserGatePolicyLoadResult | null;
  baselineCommittedUserPolicy?: UserGatePolicyLoadResult | null;
  baselineUserPolicyRelPath?: string;
  baselineGitHead?: string | null;
  baselineRepoPolicy?: RepoGateConfig | null;
  baselineInGitRepo?: boolean;
  baselineLoadErrors?: string[];
  baselineWorktreePaths?: string[];
  baselineWorktreeHeads?: Record<string, string | null>;
  baselineRepoRoot?: string;
  baselineCallerInGitRepo?: boolean;
  baselineCallerRepoRoot?: string;
  sessionWorktreePath?: string | null;
}

const TEST_ASSERTION_PATTERN = /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(/g;
const PY_TEST_ASSERTION_PATTERN =
  /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(|\bassert\b/g;
const GATE_SCRIPT_ASSERTION_PATTERN =
  /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(|process\.exitCode\s*=\s*[1-9][0-9]*|process\.exit\s*\(\s*[1-9][0-9]*|\bexit\s+[1-9][0-9]*\b|\bfail\s*\(/g;
const PY_GATE_SCRIPT_ASSERTION_PATTERN =
  /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(|\bassert\b|\bsys\.exit\s*\(\s*[1-9][0-9]*|\braise\s+SystemExit\s*\(\s*[1-9][0-9]*|\bexit\s*\(\s*[1-9][0-9]*|\bfail\s*\(/g;
const WORKFLOW_GATE_COMMAND_PATTERN =
  /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(|process\.exitCode\s*=\s*[1-9][0-9]*|process\.exit\s*\(\s*[1-9][0-9]*|\bexit\s+[1-9][0-9]*\b|\bfail\s*\(|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:verify|test(?::[a-zA-Z0-9_:-]+)?|check(?::[a-zA-Z0-9_:-]+)?|typecheck|lint(?::[a-zA-Z0-9_:-]+)?|validate)\b|\b(?:vitest|jest|playwright|cypress|pytest|mocha|ava|tap|tsc|eslint|biome|ruff|mypy|flake8|shellcheck)\b|\b(?:cargo|go|dotnet|mvn|gradle|bundle\s+exec|make|just|tox|nox|ctest)\s+(?:test|check|verify|clippy|vet|lint)\b/g;
const SKIPPED_TEST_PATTERN =
  /\b(?:(?:it|test|describe)\.(?:skip|todo)|(?:xit|xtest|xdescribe))\s*\(/g;

function normalizeMatchPath(filePath: string): string {
  const slashed =
    process.platform === "win32" ? filePath.replace(/\\/g, "/") : filePath;
  return slashed.replace(/^\.\//, "");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  const prefix = normalized.includes("/") ? "^" : "^(?:.*/)?";
  return new RegExp(`${prefix}${regex}$`, "i");
}

function matchesAnyPattern(
  filePath: string,
  patterns: readonly string[]
): boolean {
  const normalized = normalizeMatchPath(filePath);
  if (!normalized) {
    return false;
  }
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

function countMatches(text: string, regex: RegExp): number {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, flags);
  return [...text.matchAll(cloned)].length;
}

type GitExecResult =
  | { ok: true; stdout: string }
  | { ok: false; error: string };

const GIT_MAX_BUFFER_BYTES = 50 * 1024 * 1024;

function runGitStrict(repoDir: string, args: string[]): GitExecResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
    return { ok: true, stdout };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function runGit(repoDir: string, args: string[]): string | null {
  const res = runGitStrict(repoDir, args);
  return res.ok ? res.stdout : null;
}

function hasGitHead(repoDir: string): boolean {
  return runGit(repoDir, ["rev-parse", "--verify", "HEAD"]) !== null;
}

function isGitRepository(dir: string): boolean {
  return fs.existsSync(dir) && runGit(dir, ["rev-parse", "--git-dir"]) !== null;
}

function getEmptyTreeHash(repoRoot: string): string {
  return (
    runGit(repoRoot, ["hash-object", "-t", "tree", "/dev/null"])?.replace(
      /[\r\n]+$/,
      ""
    ) ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
  );
}

type GitTreeFileResolution =
  | { kind: "content"; content: string }
  | {
      kind: "external_symlink";
      target: string;
      chain: Array<{ relPath: string; target: string }>;
    }
  | { kind: "unresolvable_symlink"; error: string }
  | { kind: "error"; error: string }
  | { kind: "missing" };

function resolveRepoRelativeSymlink(
  currentRel: string,
  rawTarget: string
): string | null {
  if (rawTarget.startsWith("/")) {
    return null;
  }
  const normalizedTarget =
    process.platform === "win32" ? rawTarget.replace(/\\/g, "/") : rawTarget;
  const dirName = path.posix.dirname(currentRel);
  const joined =
    dirName === "."
      ? normalizedTarget
      : path.posix.join(dirName, normalizedTarget);
  const normalized = path.posix.normalize(joined);
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return null;
  }
  return normalized;
}

function appendExternalTargetSuffix(baseTarget: string, rest: string): string {
  if (!rest) {
    return baseTarget;
  }
  const trimmed = baseTarget.endsWith("/")
    ? baseTarget.slice(0, -1)
    : baseTarget;
  return `${trimmed}/${rest}`;
}

function splitPosixTargetSegments(rawTarget: string): string[] {
  const normalized =
    process.platform === "win32" ? rawTarget.replace(/\\/g, "/") : rawTarget;
  return normalized.split("/").filter((s) => s.length > 0);
}

type GitSingleEntryLookup =
  | { kind: "missing" }
  | { kind: "regular"; content: string }
  | { kind: "symlink"; target: string }
  | { kind: "other" }
  | { kind: "error"; error: string };

function lookupGitSingleEntry(
  repoRoot: string,
  refOrIndex: string | "INDEX",
  relPath: string
): GitSingleEntryLookup {
  if (refOrIndex === "INDEX") {
    const lsRes = runGitStrict(repoRoot, [
      "--literal-pathspecs",
      "ls-files",
      "-s",
      "-z",
      "--",
      relPath,
    ]);
    if (!lsRes.ok) {
      return { kind: "error", error: lsRes.error };
    }
    const records = lsRes.stdout.split("\0").filter(Boolean);
    if (records.length === 0) {
      return { kind: "missing" };
    }
    const parsedEntries: Array<{ mode: string; stage: string }> = [];
    for (const rec of records) {
      const tabIdx = rec.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = rec.slice(0, tabIdx).split(" ");
      if (meta.length >= 3) {
        parsedEntries.push({ mode: meta[0]!, stage: meta[2]! });
      }
    }
    if (
      parsedEntries.length !== 1 ||
      parsedEntries.some((e) => e.stage !== "0")
    ) {
      return {
        kind: "error",
        error: `Unmerged or ambiguous index entry for "${relPath}".`,
      };
    }
    const mode = parsedEntries[0]!.mode;
    if (mode === "100644" || mode === "100755") {
      const showRes = runGitStrict(repoRoot, ["show", `:${relPath}`]);
      return showRes.ok
        ? { kind: "regular", content: showRes.stdout }
        : { kind: "error", error: showRes.error };
    }
    if (mode === "120000") {
      const targetRes = runGitStrict(repoRoot, ["show", `:${relPath}`]);
      return targetRes.ok
        ? { kind: "symlink", target: targetRes.stdout }
        : { kind: "error", error: targetRes.error };
    }
    return { kind: "other" };
  }

  const treeRes = runGitStrict(repoRoot, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    refOrIndex,
    "--",
    relPath,
  ]);
  if (!treeRes.ok) {
    return { kind: "error", error: treeRes.error };
  }
  const treeOut = treeRes.stdout;
  if (!treeOut) {
    return { kind: "missing" };
  }
  if (/^100(?:644|755) blob /.test(treeOut)) {
    const showRes = runGitStrict(repoRoot, [
      "show",
      `${refOrIndex}:${relPath}`,
    ]);
    return showRes.ok
      ? { kind: "regular", content: showRes.stdout }
      : { kind: "error", error: showRes.error };
  }
  if (/^120000 blob /.test(treeOut)) {
    const targetRes = runGitStrict(repoRoot, [
      "show",
      `${refOrIndex}:${relPath}`,
    ]);
    return targetRes.ok
      ? { kind: "symlink", target: targetRes.stdout }
      : { kind: "error", error: targetRes.error };
  }
  return { kind: "other" };
}

function checkGitObjectType(
  repoRoot: string,
  refOrIndex: string | "INDEX",
  relPath: string
): "blob" | "tree" | "missing" | { error: string } {
  const spec = refOrIndex === "INDEX" ? `:${relPath}\n` : `${refOrIndex}:${relPath}\n`;
  let out: string;
  try {
    out = execFileSync("git", ["cat-file", "--batch-check"], {
      cwd: repoRoot,
      input: spec,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const line = out.split(/\r?\n/)[0] ?? "";
  if (!line || line.endsWith(" missing")) {
    return "missing";
  }
  const fields = line.split(" ");
  if (fields[1] === "blob") {
    return "blob";
  }
  if (fields[1] === "tree") {
    return "tree";
  }
  return "missing";
}

function resolveGitPathComponents(
  repoRoot: string,
  refOrIndex: string | "INDEX",
  relPath: string,
  maxDepth = 32
): GitTreeFileResolution {
  const realRepoDir = fs.realpathSync(repoRoot);
  let resolvedParts: string[] = [];
  let pending = splitPosixTargetSegments(relPath);
  const chain: Array<{ relPath: string; target: string }> = [];
  let symlinksFollowed = 0;

  if (pending.length === 0) {
    return { kind: "missing" };
  }

  // Fast path for direct non-dot paths when there are no intermediate directory symlinks.
  if (!pending.includes(".") && !pending.includes("..")) {
    const directRel = pending.join("/");
    const direct = lookupGitSingleEntry(repoRoot, refOrIndex, directRel);
    if (direct.kind === "error") {
      return { kind: "error", error: direct.error };
    }
    if (direct.kind === "regular") {
      return { kind: "content", content: direct.content };
    }
    if (direct.kind === "symlink") {
      symlinksFollowed += 1;
      chain.push({ relPath: directRel, target: direct.target });
      if (direct.target.startsWith("/")) {
        const classified = classifyAbsoluteGitSymlinkTarget(
          realRepoDir,
          direct.target,
          []
        );
        if (!classified.insideRepo) {
          return {
            kind: "external_symlink",
            target: classified.externalTarget,
            chain,
          };
        }
        resolvedParts = [];
        pending = classified.segments;
      } else {
        resolvedParts = pending.slice(0, -1);
        pending = splitPosixTargetSegments(direct.target);
      }
    } else if (direct.kind === "other") {
      return { kind: "missing" };
    }
  }

  while (pending.length > 0) {
    const seg = pending.shift()!;
    if (seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (resolvedParts.length > 0) {
        resolvedParts.pop();
        continue;
      }
      if (chain.length === 0) {
        return { kind: "missing" };
      }
      return {
        kind: "external_symlink",
        target: ["..", ...pending].join("/"),
        chain,
      };
    }

    const candidateRel =
      resolvedParts.length === 0 ? seg : `${resolvedParts.join("/")}/${seg}`;

    if (pending.length === 0) {
      const entry = lookupGitSingleEntry(repoRoot, refOrIndex, candidateRel);
      if (entry.kind === "error") {
        return { kind: "error", error: entry.error };
      }
      if (entry.kind === "regular") {
        return { kind: "content", content: entry.content };
      }
      if (entry.kind === "symlink") {
        symlinksFollowed += 1;
        if (symlinksFollowed > maxDepth) {
          return refOrIndex === "INDEX"
            ? {
                kind: "unresolvable_symlink",
                error: `Exceeded symlink resolution depth for staged "${relPath}".`,
              }
            : { kind: "missing" };
        }
        chain.push({ relPath: candidateRel, target: entry.target });
        if (entry.target.startsWith("/")) {
          const classified = classifyAbsoluteGitSymlinkTarget(
            realRepoDir,
            entry.target,
            []
          );
          if (!classified.insideRepo) {
            return {
              kind: "external_symlink",
              target: classified.externalTarget,
              chain,
            };
          }
          resolvedParts = [];
          pending = classified.segments;
          continue;
        }
        pending.unshift(...splitPosixTargetSegments(entry.target));
        continue;
      }
      if (chain.length === 0) {
        return { kind: "missing" };
      }
      return refOrIndex === "INDEX"
        ? {
            kind: "unresolvable_symlink",
            error:
              entry.kind === "missing"
                ? `Symlink target "${candidateRel}" for "${relPath}" is missing in Git index.`
                : `Symlink target "${candidateRel}" for "${relPath}" is not a regular file in Git index.`,
          }
        : { kind: "missing" };
    }

    // Intermediate path component: check if it is a symlink in the inspected tree/index.
    const objType = checkGitObjectType(repoRoot, refOrIndex, candidateRel);
    if (typeof objType === "object") {
      return { kind: "error", error: objType.error };
    }
    if (objType === "blob") {
      const entry = lookupGitSingleEntry(repoRoot, refOrIndex, candidateRel);
      if (entry.kind === "error") {
        return { kind: "error", error: entry.error };
      }
      if (entry.kind === "symlink") {
        symlinksFollowed += 1;
        if (symlinksFollowed > maxDepth) {
          return refOrIndex === "INDEX"
            ? {
                kind: "unresolvable_symlink",
                error: `Exceeded symlink resolution depth for staged "${relPath}".`,
              }
            : { kind: "missing" };
        }
        chain.push({ relPath: candidateRel, target: entry.target });
        if (entry.target.startsWith("/")) {
          const classified = classifyAbsoluteGitSymlinkTarget(
            realRepoDir,
            entry.target,
            pending
          );
          if (!classified.insideRepo) {
            return {
              kind: "external_symlink",
              target: classified.externalTarget,
              chain,
            };
          }
          resolvedParts = [];
          pending = classified.segments;
          continue;
        }
        pending.unshift(...splitPosixTargetSegments(entry.target));
        continue;
      }
      if (chain.length === 0) {
        return { kind: "missing" };
      }
      return refOrIndex === "INDEX"
        ? {
            kind: "unresolvable_symlink",
            error: `Intermediate path "${candidateRel}" for "${relPath}" is not a directory or symlink in Git index.`,
          }
        : { kind: "missing" };
    }
    if (objType === "tree") {
      resolvedParts.push(seg);
      continue;
    }
    // "missing": commit trees represent every existing directory as a tree object;
    // the Git index has no directory objects so intermediate dirs stay virtual until final leaf lookup.
    if (refOrIndex === "INDEX") {
      resolvedParts.push(seg);
      continue;
    }
    return { kind: "missing" };
  }

  return chain.length === 0
    ? { kind: "missing" }
    : refOrIndex === "INDEX"
      ? {
          kind: "unresolvable_symlink",
          error: `Symlink target for "${relPath}" did not resolve to a file in Git index.`,
        }
      : { kind: "missing" };
}

function readGitFileOrExternalLink(
  repoRoot: string,
  ref: string,
  relPath: string,
  maxDepth = 32
): GitTreeFileResolution {
  return resolveGitPathComponents(repoRoot, ref, relPath, maxDepth);
}

function readGitIndexFileOrExternalLink(
  repoRoot: string,
  relPath: string,
  maxDepth = 32
): GitTreeFileResolution {
  return resolveGitPathComponents(repoRoot, "INDEX", relPath, maxDepth);
}

function readGitFileResolvingSymlinks(
  repoRoot: string,
  ref: string,
  relPath: string,
  maxDepth = 16
): string | null {
  const res = readGitFileOrExternalLink(repoRoot, ref, relPath, maxDepth);
  return res.kind === "content" ? res.content : null;
}

function splitNonEmptyLines(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function splitNulPaths(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  return raw.split("\0").filter((entry) => entry.length > 0);
}

function validateAntiBypassPatterns(
  patterns: readonly string[] | undefined,
  origin: string
): void {
  if (!patterns) {
    return;
  }
  for (const pattern of patterns) {
    try {
      new RegExp(pattern, "i");
    } catch (err) {
      throw new Error(
        `Invalid antiBypassPatterns regex "${pattern}" in ${origin}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

type GitBlobReadResult =
  | { ok: true; content: string }
  | {
      ok: false;
      missing: boolean;
      error?: string;
      isSymlink?: boolean;
      notRegular?: boolean;
    };

function readGitBlobStrict(
  repoDir: string,
  ref: string,
  relPath: string
): GitBlobReadResult {
  const treeOut = runGit(repoDir, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    ref,
    "--",
    relPath,
  ]);
  if (!treeOut) {
    return { ok: false, missing: true };
  }
  if (/^120000 blob /.test(treeOut)) {
    return { ok: false, missing: true, isSymlink: true };
  }
  if (!/^100(?:644|755) blob /.test(treeOut)) {
    return { ok: false, missing: true, notRegular: true };
  }
  const showRes = runGitStrict(repoDir, ["show", `${ref}:${relPath}`]);
  if (!showRes.ok) {
    return { ok: false, missing: false, error: showRes.error };
  }
  return { ok: true, content: showRes.stdout };
}

function readGitIndexBlobStrict(
  repoDir: string,
  relPath: string
): GitBlobReadResult {
  const lsRes = runGitStrict(repoDir, [
    "--literal-pathspecs",
    "ls-files",
    "-s",
    "-z",
    "--",
    relPath,
  ]);
  if (!lsRes.ok) {
    return { ok: false, missing: false, error: lsRes.error };
  }
  const records = lsRes.stdout.split("\0").filter(Boolean);
  if (records.length === 0) {
    return { ok: false, missing: true };
  }
  if (
    records.length > 1 ||
    records.some((r) => {
      const tabIdx = r.indexOf("\t");
      if (tabIdx === -1) return false;
      const stage = r.slice(0, tabIdx).split(" ")[2];
      return stage !== "0";
    })
  ) {
    return {
      ok: false,
      missing: false,
      error: `Unmerged index entry for "${relPath}".`,
    };
  }
  const lsOut = records[0]!;
  if (/^120000 /.test(lsOut)) {
    return { ok: false, missing: true, isSymlink: true };
  }
  if (!/^100(?:644|755) /.test(lsOut)) {
    return { ok: false, missing: true, notRegular: true };
  }
  const showRes = runGitStrict(repoDir, ["show", `:${relPath}`]);
  if (!showRes.ok) {
    return { ok: false, missing: false, error: showRes.error };
  }
  return { ok: true, content: showRes.stdout };
}

function getBlobCacheKey(ref: string | "INDEX", relPath: string): string {
  return `${ref === "INDEX" ? ":INDEX" : ref}\0${relPath}`;
}

type GitBlobMetricsResult =
  | {
      ok: true;
      testAssertions: number;
      skippedTests: number;
      gateChecks: number;
    }
  | {
      ok: false;
      missing: boolean;
      error?: string;
      isSymlink?: boolean;
      notRegular?: boolean;
    };

type RatchetLangFamily = "js" | "jsx" | "py" | "sh" | "yaml";

const JS_REGEX_PREFIX_WORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

function getRatchetLangFamily(filePath?: string): RatchetLangFamily {
  if (!filePath) {
    return "js";
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx" || ext === ".jsx") {
    return "jsx";
  }
  if (ext === ".py") {
    return "py";
  }
  if (ext === ".yml" || ext === ".yaml") {
    return "yaml";
  }
  if (
    ext === ".sh" ||
    ext === ".bash" ||
    ext === ".zsh" ||
    ext === ".rb" ||
    ext === ".toml"
  ) {
    return "sh";
  }
  return "js";
}

function appendNewlines(
  out: string[],
  text: string,
  start: number,
  end: number
): void {
  let count = 0;
  for (let k = start; k < end; k += 1) {
    if (text[k] === "\n") {
      count += 1;
    }
  }
  if (count > 0) {
    out.push("\n".repeat(count));
  }
}

function isLikelyJsxOpeningTag(content: string, ltIdx: number): boolean {
  const n = content.length;
  if (content[ltIdx + 1] === ">") {
    return true;
  }
  const first = content[ltIdx + 1];
  if (!first || !/[A-Za-z_$]/.test(first)) {
    return false;
  }
  let idx = ltIdx + 2;
  while (idx < n && /[A-Za-z0-9_$.:-]/.test(content[idx]!)) {
    idx += 1;
  }
  while (idx < n && /\s/.test(content[idx]!)) {
    idx += 1;
  }
  const next = content[idx];
  if (!next) {
    return false;
  }
  if (next === "/") {
    if (content[idx + 1] !== ">") {
      return false;
    }
  } else if (next !== ">" && next !== "{" && !/[A-Za-z_$]/.test(next)) {
    return false;
  }

  let braceDepth = 0;
  while (idx < n) {
    const c = content[idx]!;
    if (c === "'" || c === '"') {
      const q = c;
      idx += 1;
      while (idx < n) {
        if (content[idx] === "\\") {
          idx += 2;
          continue;
        }
        if (content[idx] === q) {
          idx += 1;
          break;
        }
        idx += 1;
      }
      continue;
    }
    if (c === "{") {
      braceDepth += 1;
      idx += 1;
      continue;
    }
    if (c === "}") {
      if (braceDepth === 0) {
        return false;
      }
      braceDepth -= 1;
      idx += 1;
      continue;
    }
    if (braceDepth === 0) {
      if (c === "/" && content[idx + 1] === ">") {
        return true;
      }
      if (c === ">") {
        return true;
      }
      if (c === "," || c === ";") {
        return false;
      }
      if (content.startsWith("extends", idx)) {
        const beforeOk = idx === 0 || !/[A-Za-z0-9_$]/.test(content[idx - 1]!);
        const afterCh = content[idx + 7];
        const afterOk = !afterCh || /\s/.test(afterCh);
        if (beforeOk && afterOk) {
          return false;
        }
      }
    }
    idx += 1;
  }
  return false;
}

type JsScanFrame =
  | { kind: "template"; braceDepth: number }
  | { kind: "jsx_tag" }
  | { kind: "jsx_children" }
  | { kind: "jsx_expr"; braceDepth: number };

function stripJsCommentsAndStrings(content: string, enableJsx = false): string {
  const out: string[] = [];
  const frames: JsScanFrame[] = [];
  const n = content.length;
  let i = 0;
  let chunkStart = 0;
  let prevNonWs = "";
  let prevWord = "";
  let prevWasArrow = false;

  const flushTo = (idx: number): void => {
    if (idx > chunkStart) {
      out.push(content.slice(chunkStart, idx));
    }
  };

  const scanTemplateBody = (startIdx: number): number => {
    let idx = startIdx;
    out.push(" ");
    while (idx < n) {
      const ch = content[idx]!;
      if (ch === "\\") {
        idx += 2;
        continue;
      }
      if (ch === "`") {
        appendNewlines(out, content, startIdx, idx);
        out.push(" ");
        prevNonWs = "`";
        prevWord = "";
        prevWasArrow = false;
        chunkStart = idx + 1;
        return idx + 1;
      }
      if (ch === "$" && content[idx + 1] === "{") {
        appendNewlines(out, content, startIdx, idx);
        frames.push({ kind: "template", braceDepth: 0 });
        out.push("${");
        prevNonWs = "{";
        prevWord = "";
        prevWasArrow = false;
        chunkStart = idx + 2;
        return idx + 2;
      }
      idx += 1;
    }
    appendNewlines(out, content, startIdx, n);
    chunkStart = n;
    return idx;
  };

  while (i < n) {
    const ch = content[i]!;
    const top = frames[frames.length - 1];

    if (enableJsx && top?.kind === "jsx_children") {
      if (ch === "<" && content[i + 1] === "/") {
        let j = i + 2;
        while (j < n && content[j] !== ">") {
          j += 1;
        }
        const endIdx = j < n ? j + 1 : n;
        appendNewlines(out, content, i, endIdx);
        frames.pop();
        prevNonWs = ">";
        prevWord = "";
        prevWasArrow = false;
        i = endIdx;
        chunkStart = i;
        continue;
      }
      if (ch === "<" && isLikelyJsxOpeningTag(content, i)) {
        out.push(" ");
        if (content[i + 1] === ">") {
          frames.push({ kind: "jsx_children" });
          i += 2;
        } else {
          frames.push({ kind: "jsx_tag" });
          i += 2;
          while (i < n && /[A-Za-z0-9_$.:-]/.test(content[i]!)) {
            i += 1;
          }
        }
        prevWasArrow = false;
        chunkStart = i;
        continue;
      }
      if (ch === "{") {
        frames.push({ kind: "jsx_expr", braceDepth: 0 });
        out.push("{");
        prevNonWs = "{";
        prevWord = "";
        prevWasArrow = false;
        i += 1;
        chunkStart = i;
        continue;
      }
      if (ch === "\n") {
        out.push("\n");
      }
      i += 1;
      chunkStart = i;
      continue;
    }

    if (enableJsx && top?.kind === "jsx_tag") {
      if (ch === "/" && content[i + 1] === ">") {
        frames.pop();
        out.push(" ");
        prevNonWs = ">";
        prevWord = "";
        prevWasArrow = false;
        i += 2;
        chunkStart = i;
        continue;
      }
      if (ch === ">") {
        frames[frames.length - 1] = { kind: "jsx_children" };
        out.push(" ");
        prevNonWs = ">";
        prevWord = "";
        prevWasArrow = false;
        i += 1;
        chunkStart = i;
        continue;
      }
      if (ch === "{") {
        frames.push({ kind: "jsx_expr", braceDepth: 0 });
        out.push("{");
        prevNonWs = "{";
        prevWord = "";
        prevWasArrow = false;
        i += 1;
        chunkStart = i;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        const s = i + 1;
        i += 1;
        while (i < n) {
          if (content[i] === "\\") {
            i += 2;
            continue;
          }
          if (content[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        }
        appendNewlines(out, content, s, Math.min(i, n));
        chunkStart = i;
        continue;
      }
      if (ch === "\n") {
        out.push("\n");
      }
      i += 1;
      chunkStart = i;
      continue;
    }

    if (
      enableJsx &&
      ch === "<" &&
      content[i + 1] !== "/" &&
      (!prevNonWs ||
        prevWasArrow ||
        "([{:;,=!?&|+-*~^%>".includes(prevNonWs) ||
        JS_REGEX_PREFIX_WORDS.has(prevWord)) &&
      isLikelyJsxOpeningTag(content, i)
    ) {
      flushTo(i);
      out.push(" ");
      if (content[i + 1] === ">") {
        frames.push({ kind: "jsx_children" });
        i += 2;
      } else {
        frames.push({ kind: "jsx_tag" });
        i += 2;
        while (i < n && /[A-Za-z0-9_$.:-]/.test(content[i]!)) {
          i += 1;
        }
      }
      prevWasArrow = false;
      chunkStart = i;
      continue;
    }

    if (ch === "=" && content[i + 1] === ">") {
      prevNonWs = ">";
      prevWord = "";
      prevWasArrow = true;
      i += 2;
      continue;
    }
    if (ch === "<" && content[i + 1] === "/") {
      prevNonWs = "/";
      prevWord = "";
      prevWasArrow = false;
      i += 2;
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      flushTo(i);
      i += 2;
      while (i < n && content[i] !== "\n") {
        i += 1;
      }
      chunkStart = i;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      flushTo(i);
      const commentStart = i + 2;
      i += 2;
      out.push(" ");
      while (i < n && !(content[i] === "*" && content[i + 1] === "/")) {
        i += 1;
      }
      appendNewlines(out, content, commentStart, i);
      if (i < n) i += 2;
      chunkStart = i;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      flushTo(i);
      const strStart = i + 1;
      i += 1;
      out.push(" ");
      while (i < n) {
        const c = content[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      appendNewlines(out, content, strStart, Math.min(i, n));
      prevNonWs = quote;
      prevWord = "";
      prevWasArrow = false;
      chunkStart = i;
      continue;
    }
    if (ch === "`") {
      flushTo(i);
      i = scanTemplateBody(i + 1);
      continue;
    }
    if (
      ch === "/" &&
      (!prevNonWs ||
        prevWasArrow ||
        "([{:;,=!?&|+-*~^%".includes(prevNonWs) ||
        JS_REGEX_PREFIX_WORDS.has(prevWord))
    ) {
      flushTo(i);
      i += 1;
      let inClass = false;
      out.push(" ");
      while (i < n) {
        const c = content[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
          i += 1;
          continue;
        }
        if (c === "]") {
          inClass = false;
          i += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          i += 1;
          break;
        }
        if (c === "\n") {
          out.push("\n");
          i += 1;
          break;
        }
        i += 1;
      }
      while (i < n && /[a-z]/i.test(content[i]!)) {
        i += 1;
      }
      prevNonWs = "/";
      prevWord = "";
      prevWasArrow = false;
      chunkStart = i;
      continue;
    }

    if (top && (top.kind === "template" || top.kind === "jsx_expr")) {
      if (ch === "{") {
        top.braceDepth += 1;
      } else if (ch === "}") {
        if (top.braceDepth === 0) {
          frames.pop();
          flushTo(i + 1);
          if (top.kind === "template") {
            i = scanTemplateBody(i + 1);
            continue;
          }
          chunkStart = i + 1;
          prevNonWs = "}";
          prevWord = "";
          prevWasArrow = false;
          i += 1;
          continue;
        }
        top.braceDepth -= 1;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(content[j]!)) {
        j += 1;
      }
      prevWord = content.slice(i, j);
      prevNonWs = content[j - 1]!;
      prevWasArrow = false;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(content[j]!)) {
        j += 1;
      }
      prevWord = "";
      prevNonWs = content[j - 1]!;
      prevWasArrow = false;
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevNonWs = ch;
      prevWord = "";
      prevWasArrow = false;
    }
    i += 1;
  }
  flushTo(n);
  return out.join("");
}

function stripPyCommentsAndStrings(content: string): string {
  const out: string[] = [];
  const n = content.length;
  let i = 0;
  let chunkStart = 0;

  const flushTo = (idx: number): void => {
    if (idx > chunkStart) {
      out.push(content.slice(chunkStart, idx));
    }
  };

  while (i < n) {
    const ch = content[i]!;
    if (ch === "#") {
      flushTo(i);
      while (i < n && content[i] !== "\n") i += 1;
      chunkStart = i;
      continue;
    }
    if (
      (ch === "'" || ch === '"') &&
      content[i + 1] === ch &&
      content[i + 2] === ch
    ) {
      const triple = ch + ch + ch;
      flushTo(i);
      const strStart = i + 3;
      i += 3;
      out.push(" ");
      while (i < n && !content.startsWith(triple, i)) {
        if (content[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
      }
      appendNewlines(out, content, strStart, Math.min(i, n));
      if (i < n) i += 3;
      chunkStart = i;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      flushTo(i);
      const strStart = i + 1;
      i += 1;
      out.push(" ");
      while (i < n) {
        const c = content[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      appendNewlines(out, content, strStart, Math.min(i, n));
      chunkStart = i;
      continue;
    }
    i += 1;
  }
  flushTo(n);
  return out.join("");
}

function stripShCommentsAndStrings(content: string): string {
  const out: string[] = [];
  const n = content.length;
  let i = 0;
  let chunkStart = 0;

  const flushTo = (idx: number): void => {
    if (idx > chunkStart) {
      out.push(content.slice(chunkStart, idx));
    }
  };

  while (i < n) {
    const ch = content[i]!;
    if (ch === "#" && (i === 0 || /\s/.test(content[i - 1]!))) {
      flushTo(i);
      while (i < n && content[i] !== "\n") i += 1;
      chunkStart = i;
      continue;
    }
    if (ch === "'") {
      flushTo(i);
      const strStart = i + 1;
      i += 1;
      out.push(" ");
      while (i < n && content[i] !== "'") {
        i += 1;
      }
      appendNewlines(out, content, strStart, i);
      if (i < n) i += 1;
      chunkStart = i;
      continue;
    }
    if (ch === '"') {
      flushTo(i);
      const strStart = i + 1;
      i += 1;
      out.push(" ");
      while (i < n) {
        const c = content[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      appendNewlines(out, content, strStart, Math.min(i, n));
      chunkStart = i;
      continue;
    }
    i += 1;
  }
  flushTo(n);
  return out.join("");
}

function stripYamlComments(content: string): string {
  const out: string[] = [];
  const n = content.length;
  let i = 0;
  let chunkStart = 0;
  let quote: "'" | '"' | null = null;

  while (i < n) {
    const ch = content[i]!;
    if (quote === null) {
      if (ch === "#" && (i === 0 || /\s/.test(content[i - 1]!))) {
        if (i > chunkStart) {
          out.push(content.slice(chunkStart, i));
        }
        while (i < n && content[i] !== "\n") {
          i += 1;
        }
        chunkStart = i;
        continue;
      }
      if (
        (ch === "'" || ch === '"') &&
        (i === 0 || /[\s:,\[{]/.test(content[i - 1]!))
      ) {
        quote = ch;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (quote === "'") {
      if (ch === "'" && content[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      quote = null;
    }
    i += 1;
  }

  if (n > chunkStart) {
    out.push(content.slice(chunkStart, n));
  }
  return out.join("");
}

function decodeYamlInlineScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    let validSingle = true;
    for (let k = 1; k < s.length - 1; k += 1) {
      if (s[k] === "'") {
        if (s[k + 1] === "'" && k + 1 < s.length - 1) {
          k += 1;
        } else {
          validSingle = false;
          break;
        }
      }
    }
    if (validSingle) {
      return s.slice(1, -1).replace(/''/g, "'");
    }
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    let out = "";
    let validDouble = true;
    for (let k = 1; k < s.length - 1; k += 1) {
      const ch = s[k]!;
      if (ch === "\\") {
        const next = s[k + 1];
        if (next === undefined || k + 1 >= s.length - 1) {
          validDouble = false;
          break;
        }
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === "r") out += "\r";
        else out += next;
        k += 1;
        continue;
      }
      if (ch === '"') {
        validDouble = false;
        break;
      }
      out += ch;
    }
    if (validDouble) {
      return out;
    }
  }
  return s;
}

function extractYamlExecutableCommands(content: string): string {
  const stripped = stripYamlComments(content);
  const lines = stripped.split("\n");
  const out: string[] = [];
  const keyRe =
    /^(\s*)(?:-\s+)?(run|command|script|before_script|after_script)\s*:\s*(.*)$/;
  const mappingKeyRe = /^\s*[A-Za-z0-9_.-]+\s*:/;
  const leadingSpaces = (s: string): number => {
    let k = 0;
    while (k < s.length && (s[k] === " " || s[k] === "\t")) {
      k += 1;
    }
    return k;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = line.match(keyRe);
    if (!m) {
      continue;
    }
    const keyIndent = line.indexOf(m[2]!);
    const inlineVal = (m[3] ?? "").trim();
    if (inlineVal === "" || /^[|>][+-]?\d*$/.test(inlineVal)) {
      const isSequenceList = inlineVal === "";
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]!;
        if (!next.trim()) {
          continue;
        }
        if (leadingSpaces(next) <= keyIndent) {
          i = j - 1;
          break;
        }
        if (isSequenceList) {
          const listItemMatch = next.match(/^\s*-\s+(.*)$/);
          out.push(
            listItemMatch ? decodeYamlInlineScalar(listItemMatch[1]!) : next
          );
        } else {
          out.push(next);
        }
        i = j;
      }
    } else {
      const scalarLines = [inlineVal];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]!;
        if (!next.trim()) {
          continue;
        }
        if (leadingSpaces(next) <= keyIndent || mappingKeyRe.test(next)) {
          i = j - 1;
          break;
        }
        scalarLines.push(next.trim());
        i = j;
      }
      out.push(decodeYamlInlineScalar(scalarLines.join(" ")));
    }
  }
  return stripShCommentsAndStrings(out.join("\n"));
}

function stripCommentsAndStrings(content: string, filePath?: string): string {
  const lang = getRatchetLangFamily(filePath);
  if (lang === "py") {
    return stripPyCommentsAndStrings(content);
  }
  if (lang === "sh") {
    return stripShCommentsAndStrings(content);
  }
  if (lang === "yaml") {
    return extractYamlExecutableCommands(content);
  }
  return stripJsCommentsAndStrings(content, lang === "jsx");
}

function summarizeBlobContent(
  content: string,
  filePath?: string
): GitBlobMetricsResult {
  const lang = getRatchetLangFamily(filePath);
  const stripped = stripCommentsAndStrings(content, filePath);
  return {
    ok: true,
    testAssertions: countMatches(
      stripped,
      lang === "py" ? PY_TEST_ASSERTION_PATTERN : TEST_ASSERTION_PATTERN
    ),
    skippedTests: countMatches(stripped, SKIPPED_TEST_PATTERN),
    gateChecks: countMatches(
      stripped,
      lang === "py"
        ? PY_GATE_SCRIPT_ASSERTION_PATTERN
        : lang === "yaml" || lang === "sh"
          ? WORKFLOW_GATE_COMMAND_PATTERN
          : GATE_SCRIPT_ASSERTION_PATTERN
    ),
  };
}

function summarizeGitBlobResult(
  blob: GitBlobReadResult,
  filePath?: string
): GitBlobMetricsResult {
  if (!blob.ok) {
    return blob;
  }
  return summarizeBlobContent(blob.content, filePath);
}

function readGitBlobMetricsBatch(
  repoDir: string,
  items: ReadonlyArray<{ relPath: string; oid: string }>
): Map<string, GitBlobMetricsResult> | null {
  if (items.length === 0) {
    return new Map();
  }
  const uniqueOids = [...new Set(items.map((item) => item.oid))];
  const neededLangsByOid = new Map<string, Set<RatchetLangFamily>>();
  for (const item of items) {
    const lang = getRatchetLangFamily(item.relPath);
    const langs = neededLangsByOid.get(item.oid) ?? new Set<RatchetLangFamily>();
    langs.add(lang);
    neededLangsByOid.set(item.oid, langs);
  }
  const input = `${uniqueOids.join("\n")}\n`;
  let outBuf: Buffer;
  try {
    outBuf = execFileSync("git", ["cat-file", "--batch"], {
      cwd: repoDir,
      input,
      encoding: null,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
  } catch {
    return null;
  }

  const byKey = new Map<string, GitBlobMetricsResult>();
  let offset = 0;
  for (const expectedOid of uniqueOids) {
    const nl = outBuf.indexOf(0x0a, offset);
    if (nl === -1) {
      return null;
    }
    const header = outBuf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      for (const lang of neededLangsByOid.get(expectedOid) ?? ["js"]) {
        byKey.set(`${lang}\0${expectedOid}`, {
          ok: false,
          missing: false,
          error: `Referenced Git blob ${expectedOid} is missing from object database.`,
        });
      }
      continue;
    }
    const parts = header.split(" ");
    const oid = parts[0] ?? expectedOid;
    const objType = parts[1];
    const size = Number.parseInt(parts[2] ?? "", 10);
    if (!objType || Number.isNaN(size) || offset + size > outBuf.length) {
      return null;
    }
    const content = outBuf.subarray(offset, offset + size).toString("utf8");
    offset += size;
    if (outBuf[offset] === 0x0a) {
      offset += 1;
    }
    for (const lang of neededLangsByOid.get(oid) ?? ["js"]) {
      const dummyExt =
        lang === "jsx"
          ? "file.tsx"
          : lang === "py"
            ? "file.py"
            : lang === "sh"
              ? "file.sh"
              : lang === "yaml"
                ? "file.yml"
                : "file.ts";
      byKey.set(`${lang}\0${oid}`, summarizeBlobContent(content, dummyExt));
    }
  }
  return byKey;
}

function prefetchGitBlobMetrics(
  repoDir: string,
  ref: string | "INDEX",
  relPaths: readonly string[],
  cache: Map<string, GitBlobMetricsResult>
): void {
  const missingFromCache = [...new Set(relPaths)].filter(
    (relPath) => !cache.has(getBlobCacheKey(ref, relPath))
  );
  if (missingFromCache.length === 0) {
    return;
  }

  const chunkSize = 200;
  const pendingOids: Array<{ relPath: string; oid: string }> = [];

  for (let i = 0; i < missingFromCache.length; i += chunkSize) {
    const chunk = missingFromCache.slice(i, i + chunkSize);
    if (ref === "INDEX") {
      const lsRes = runGitStrict(repoDir, [
        "--literal-pathspecs",
        "ls-files",
        "-s",
        "-z",
        "--",
        ...chunk,
      ]);
      if (!lsRes.ok) {
        for (const relPath of chunk) {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: false,
            error: lsRes.error,
          });
        }
        continue;
      }
      const seenByPath = new Map<
        string,
        Array<{ mode: string; oid: string; stage: string }>
      >();
      for (const rec of lsRes.stdout.split("\0")) {
        if (!rec) continue;
        const tabIdx = rec.indexOf("\t");
        if (tabIdx === -1) continue;
        const meta = rec.slice(0, tabIdx).split(" ");
        const entryPath = rec.slice(tabIdx + 1);
        if (meta.length < 3) continue;
        const list = seenByPath.get(entryPath) ?? [];
        list.push({ mode: meta[0]!, oid: meta[1]!, stage: meta[2]! });
        seenByPath.set(entryPath, list);
      }
      for (const relPath of chunk) {
        const entries = seenByPath.get(relPath);
        if (!entries || entries.length === 0) {
          cache.set(getBlobCacheKey(ref, relPath), { ok: false, missing: true });
          continue;
        }
        if (entries.some((e) => e.stage !== "0") || entries.length > 1) {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: false,
            error: `Unmerged index entry for "${relPath}".`,
          });
          continue;
        }
        const entry = entries[0]!;
        if (entry.mode === "120000") {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: true,
            isSymlink: true,
          });
        } else if (entry.mode === "100644" || entry.mode === "100755") {
          pendingOids.push({ relPath, oid: entry.oid });
        } else {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: true,
            notRegular: true,
          });
        }
      }
    } else {
      const treeRes = runGitStrict(repoDir, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        ref,
        "--",
        ...chunk,
      ]);
      if (!treeRes.ok) {
        for (const relPath of chunk) {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: false,
            error: treeRes.error,
          });
        }
        continue;
      }
      const seenByPath = new Map<
        string,
        { mode: string; type: string; oid: string }
      >();
      for (const rec of treeRes.stdout.split("\0")) {
        if (!rec) continue;
        const tabIdx = rec.indexOf("\t");
        if (tabIdx === -1) continue;
        const meta = rec.slice(0, tabIdx).split(" ");
        const entryPath = rec.slice(tabIdx + 1);
        if (meta.length < 3) continue;
        seenByPath.set(entryPath, {
          mode: meta[0]!,
          type: meta[1]!,
          oid: meta[2]!,
        });
      }
      for (const relPath of chunk) {
        const entry = seenByPath.get(relPath);
        if (!entry) {
          cache.set(getBlobCacheKey(ref, relPath), { ok: false, missing: true });
          continue;
        }
        if (entry.mode === "120000" && entry.type === "blob") {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: true,
            isSymlink: true,
          });
        } else if (
          (entry.mode === "100644" || entry.mode === "100755") &&
          entry.type === "blob"
        ) {
          pendingOids.push({ relPath, oid: entry.oid });
        } else {
          cache.set(getBlobCacheKey(ref, relPath), {
            ok: false,
            missing: true,
            notRegular: true,
          });
        }
      }
    }
  }

  if (pendingOids.length === 0) {
    return;
  }
  const oidChunkSize = 50;
  for (let i = 0; i < pendingOids.length; i += oidChunkSize) {
    const batch = pendingOids.slice(i, i + oidChunkSize);
    const fetched = readGitBlobMetricsBatch(repoDir, batch);
    if (fetched !== null) {
      for (const { relPath, oid } of batch) {
        const res = fetched.get(`${getRatchetLangFamily(relPath)}\0${oid}`);
        cache.set(
          getBlobCacheKey(ref, relPath),
          res ?? {
            ok: false,
            missing: false,
            error: `Missing blob ${oid} for "${relPath}".`,
          }
        );
      }
    } else {
      for (const { relPath } of batch) {
        const single =
          ref === "INDEX"
            ? readGitIndexBlobStrict(repoDir, relPath)
            : readGitBlobStrict(repoDir, ref, relPath);
        cache.set(
          getBlobCacheKey(ref, relPath),
          summarizeGitBlobResult(single, relPath)
        );
      }
    }
  }
}

function assertRegularPolicyFile(filePath: string): void {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Gate policy "${filePath}" must resolve to a regular file.`);
  }
}

function readPolicyFile(filePath: string): RepoGateConfig {
  assertRegularPolicyFile(filePath);
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = RepoGateConfigSchema.parse(JSON.parse(raw));
  validateAntiBypassPatterns(parsed.antiBypassPatterns, filePath);
  return parsed;
}

function parseBundledPolicyJson(
  raw: string,
  origin: string
): EffectiveGatePolicy {
  const parsed = BundledGatePolicySchema.parse(JSON.parse(raw));
  validateAntiBypassPatterns(parsed.antiBypassPatterns, origin);
  return {
    version: 1,
    enabled: parsed.enabled,
    alwaysRequireReview: parsed.alwaysRequireReview,
    protectedPaths: [...parsed.protectedPaths],
    antiBypassPatterns: [...parsed.antiBypassPatterns],
    blastRadius: {
      maxFiles: parsed.blastRadius.maxFiles,
      maxChangedLines: parsed.blastRadius.maxChangedLines,
    },
    ratchet: {
      testFilePatterns: [...parsed.ratchet.testFilePatterns],
      gateScriptPatterns: [...parsed.ratchet.gateScriptPatterns],
    },
  };
}

function readBundledPolicyFile(filePath: string): EffectiveGatePolicy {
  assertRegularPolicyFile(filePath);
  return parseBundledPolicyJson(fs.readFileSync(filePath, "utf8"), filePath);
}

function normalizeLoadedPolicy(loaded: RepoGateConfig): EffectiveGatePolicy {
  validateAntiBypassPatterns(loaded.antiBypassPatterns, "policy");
  return {
    version: 1,
    enabled: loaded.enabled ?? true,
    alwaysRequireReview: loaded.alwaysRequireReview ?? false,
    protectedPaths: [...(loaded.protectedPaths ?? [])],
    antiBypassPatterns: [...(loaded.antiBypassPatterns ?? [])],
    blastRadius: {
      maxFiles: loaded.blastRadius?.maxFiles ?? DEFAULT_BLAST_RADIUS.maxFiles,
      maxChangedLines:
        loaded.blastRadius?.maxChangedLines ?? DEFAULT_BLAST_RADIUS.maxChangedLines,
    },
    ratchet: {
      testFilePatterns: [...(loaded.ratchet?.testFilePatterns ?? [])],
      gateScriptPatterns: [...(loaded.ratchet?.gateScriptPatterns ?? [])],
    },
  };
}

let CACHED_BUNDLED_POLICY: EffectiveGatePolicy | null = null;
let CACHED_BUNDLED_POLICY_ERROR: string | null = null;

try {
  if (!fs.existsSync(BUNDLED_DEFAULT_POLICY_PATH)) {
    CACHED_BUNDLED_POLICY_ERROR = `Bundled default gate policy missing at "${BUNDLED_DEFAULT_POLICY_PATH}".`;
  } else {
    CACHED_BUNDLED_POLICY = readBundledPolicyFile(BUNDLED_DEFAULT_POLICY_PATH);
  }
} catch (err) {
  CACHED_BUNDLED_POLICY_ERROR = `Malformed bundled default gate policy at "${BUNDLED_DEFAULT_POLICY_PATH}": ${err instanceof Error ? err.message : String(err)}`;
}

/** Loads the immutable startup snapshot of `policies/default-gate.json` (or an explicit custom bundle path). */
export function loadBundledDefaultGatePolicy(
  policyPath = BUNDLED_DEFAULT_POLICY_PATH
): EffectiveGatePolicy {
  const resolved = path.resolve(policyPath);
  if (resolved === BUNDLED_DEFAULT_POLICY_PATH) {
    if (CACHED_BUNDLED_POLICY) {
      return structuredClone(CACHED_BUNDLED_POLICY);
    }
    throw new Error(
      CACHED_BUNDLED_POLICY_ERROR ??
        `Bundled default gate policy could not be loaded from "${BUNDLED_DEFAULT_POLICY_PATH}".`
    );
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`Bundled default gate policy not found at "${resolved}".`);
  }
  return readBundledPolicyFile(resolved);
}

function preserveSymlinkAbsPath(rawPath: string): string {
  if (path.isAbsolute(rawPath)) {
    return rawPath;
  }
  const base =
    process.cwd().replace(/[\\/]+$/, "") || path.parse(process.cwd()).root;
  return `${base}${path.sep}${rawPath}`;
}

function getConfiguredUserPolicyLocation(
  options: PolicyResolutionOptions = {}
): { source: string; filePath?: string; disabledOverride?: string } {
  const env = options.env ?? process.env;
  const envPolicy = env[GATE_POLICY_ENV_VAR]?.trim();
  if (envPolicy) {
    const normalized = envPolicy.toLowerCase();
    if (normalized === "off" || normalized === "none" || normalized === "disabled") {
      return {
        source: `env:${GATE_POLICY_ENV_VAR}=${normalized}`,
        disabledOverride: normalized,
      };
    }
    const configuredEnvPath = preserveSymlinkAbsPath(envPolicy);
    return {
      source: `env:${GATE_POLICY_ENV_VAR}(${configuredEnvPath})`,
      filePath: configuredEnvPath,
    };
  }

  const home = options.marshaiHome ?? getMarshaiHome();
  const baseHome = home.replace(/[\\/]+$/, "") || path.parse(home).root;
  const userPolicyPath = `${baseHome}${path.sep}${USER_GATE_POLICY_FILENAME}`;
  return {
    source: `user:${userPolicyPath}`,
    filePath: userPolicyPath,
  };
}

/** Loads an optional user-level external policy via MARSHAI_GATE_POLICY or <MARSHAI_HOME>/gate-policy.json. */
export function loadUserGatePolicy(
  options: PolicyResolutionOptions = {}
): UserGatePolicyLoadResult | null {
  const location = getConfiguredUserPolicyLocation(options);
  if (location.disabledOverride) {
    return {
      config: { version: 1, enabled: false },
      source: location.source,
    };
  }
  const env = options.env ?? process.env;
  if (env[GATE_POLICY_ENV_VAR]?.trim()) {
    return {
      config: readPolicyFile(location.filePath!),
      source: location.source,
      filePath: location.filePath,
    };
  }

  try {
    fs.lstatSync(location.filePath!);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  return {
    config: readPolicyFile(location.filePath!),
    source: location.source,
    filePath: location.filePath,
  };
}

/** Loads and validates an optional regular `<repoDir>/.marshai-gate.json` file (rejects symlinks). */
export function loadRepoGateConfig(repoDir: string): RepoGateConfig | null {
  const configPath = path.join(repoDir, GATE_CONFIG_FILENAME);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  if (!stat.isFile()) {
    throw new Error(
      `Repository gate policy "${GATE_CONFIG_FILENAME}" must be a regular file, not a symlink or directory.`
    );
  }
  return readPolicyFile(configPath);
}

function mergePolicyLayer(
  base: EffectiveGatePolicy,
  layer: RepoGateConfig
): EffectiveGatePolicy {
  const replaceInherited = layer.extends === "none";
  return {
    version: 1,
    enabled: layer.enabled ?? base.enabled,
    alwaysRequireReview: layer.alwaysRequireReview ?? base.alwaysRequireReview,
    protectedPaths: replaceInherited
      ? [...(layer.protectedPaths ?? [])]
      : [...new Set([...base.protectedPaths, ...(layer.protectedPaths ?? [])])],
    antiBypassPatterns: replaceInherited
      ? [...(layer.antiBypassPatterns ?? [])]
      : [
          ...new Set([
            ...base.antiBypassPatterns,
            ...(layer.antiBypassPatterns ?? []),
          ]),
        ],
    blastRadius: {
      maxFiles: layer.blastRadius?.maxFiles ?? base.blastRadius.maxFiles,
      maxChangedLines:
        layer.blastRadius?.maxChangedLines ?? base.blastRadius.maxChangedLines,
    },
    ratchet: {
      testFilePatterns: replaceInherited
        ? [...(layer.ratchet?.testFilePatterns ?? [])]
        : [
            ...new Set([
              ...base.ratchet.testFilePatterns,
              ...(layer.ratchet?.testFilePatterns ?? []),
            ]),
          ],
      gateScriptPatterns: replaceInherited
        ? [...(layer.ratchet?.gateScriptPatterns ?? [])]
        : [
            ...new Set([
              ...base.ratchet.gateScriptPatterns,
              ...(layer.ratchet?.gateScriptPatterns ?? []),
            ]),
          ],
    },
  };
}

function resolvePolicyWithRepoLayer(
  repoLayer: RepoGateConfig | null,
  options: PolicyResolutionOptions = {},
  userLayerOverride?: UserGatePolicyLoadResult | null
): { policy: EffectiveGatePolicy; policySource: string } {
  let effective = loadBundledDefaultGatePolicy(options.bundledPolicyPath);
  let policySource = options.bundledPolicyPath
    ? `bundled:${options.bundledPolicyPath}`
    : "bundled:policies/default-gate.json";

  const userLayer =
    userLayerOverride !== undefined
      ? userLayerOverride
      : loadUserGatePolicy(options);
  if (userLayer) {
    effective = mergePolicyLayer(effective, userLayer.config);
    policySource = userLayer.source;
  }

  if (repoLayer) {
    effective = mergePolicyLayer(effective, repoLayer);
    policySource = `repo:${GATE_CONFIG_FILENAME}`;
  }

  if (!effective.enabled) {
    policySource = `disabled(${policySource})`;
  }

  return { policy: effective, policySource };
}

function resolveEffectiveGatePolicyAtRoot(
  repoRoot: string,
  options: PolicyResolutionOptions = {}
): { policy: EffectiveGatePolicy; policySource: string } {
  const repoLayer = loadRepoGateConfig(repoRoot);
  return resolvePolicyWithRepoLayer(repoLayer, options);
}

/** Resolves effective gate policy: repo (.marshai-gate.json) > user external policy > bundled default > explicit disable. */
export function resolveEffectiveGatePolicy(
  repoDir: string,
  options: PolicyResolutionOptions = {}
): { policy: EffectiveGatePolicy; policySource: string } {
  const repoRoot = resolveGitWorktreeRoot(repoDir);
  return resolveEffectiveGatePolicyAtRoot(repoRoot, options);
}

/** Returns true when a file path matches the active policy's protected patterns. */
export function isProtectedPath(
  filePath: string,
  patterns: readonly string[]
): boolean {
  return matchesAnyPattern(filePath, patterns);
}

interface GitNameStatusEntry {
  status: string;
  oldPath: string;
  newPath?: string;
}

function parseNameStatusZ(raw: string | null): GitNameStatusEntry[] {
  if (!raw) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: GitNameStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldRaw = tokens[i + 1];
      const newRaw = tokens[i + 2];
      if (oldRaw !== undefined && newRaw !== undefined) {
        entries.push({
          status,
          oldPath: oldRaw,
          newPath: newRaw,
        });
      }
      i += 3;
    } else {
      const fileRaw = tokens[i + 1];
      if (fileRaw !== undefined) {
        entries.push({
          status,
          oldPath: fileRaw,
        });
      }
      i += 2;
    }
  }

  return entries;
}

function diffEffectivePolicies(
  headPolicy: EffectiveGatePolicy,
  workingPolicy: EffectiveGatePolicy,
  violations: string[],
  label = GATE_CONFIG_FILENAME
): void {
  if (headPolicy.enabled && !workingPolicy.enabled) {
    violations.push(
      `${label}: disabled effective gate evaluation (enabled=false).`
    );
  }

  if (headPolicy.alwaysRequireReview && !workingPolicy.alwaysRequireReview) {
    violations.push(
      `${label}: lowered effective alwaysRequireReview from true to false.`
    );
  }

  const workingProtected = new Set(workingPolicy.protectedPaths);
  for (const entry of headPolicy.protectedPaths) {
    if (!workingProtected.has(entry)) {
      violations.push(`${label}: removed protectedPaths entry "${entry}".`);
    }
  }

  const workingAntiBypass = new Set(workingPolicy.antiBypassPatterns);
  for (const pattern of headPolicy.antiBypassPatterns) {
    if (!workingAntiBypass.has(pattern)) {
      violations.push(`${label}: removed antiBypassPatterns entry "${pattern}".`);
    }
  }

  const workingRatchetTests = new Set(workingPolicy.ratchet.testFilePatterns);
  for (const pattern of headPolicy.ratchet.testFilePatterns) {
    if (!workingRatchetTests.has(pattern)) {
      violations.push(
        `${label}: removed ratchet.testFilePatterns entry "${pattern}".`
      );
    }
  }

  const workingRatchetGates = new Set(workingPolicy.ratchet.gateScriptPatterns);
  for (const pattern of headPolicy.ratchet.gateScriptPatterns) {
    if (!workingRatchetGates.has(pattern)) {
      violations.push(
        `${label}: removed ratchet.gateScriptPatterns entry "${pattern}".`
      );
    }
  }

  if (workingPolicy.blastRadius.maxFiles > headPolicy.blastRadius.maxFiles) {
    violations.push(
      `${label}: relaxed blastRadius.maxFiles (${headPolicy.blastRadius.maxFiles} -> ${workingPolicy.blastRadius.maxFiles}).`
    );
  }

  if (
    workingPolicy.blastRadius.maxChangedLines >
    headPolicy.blastRadius.maxChangedLines
  ) {
    violations.push(
      `${label}: relaxed blastRadius.maxChangedLines (${headPolicy.blastRadius.maxChangedLines} -> ${workingPolicy.blastRadius.maxChangedLines}).`
    );
  }
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function resolvePathComponents(
  initialRoot: string,
  initialSegments: string[],
  maxDepth = 40
): string {
  let currentRoot = initialRoot;
  let resolvedParts: string[] = [];
  let virtualParts: string[] = [];
  const pending = [...initialSegments];
  let symlinksFollowed = 0;

  while (pending.length > 0) {
    const seg = pending.shift()!;
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (virtualParts.length > 0) {
        virtualParts.pop();
      } else if (resolvedParts.length > 0) {
        resolvedParts.pop();
      }
      continue;
    }
    if (virtualParts.length > 0) {
      virtualParts.push(seg);
      continue;
    }
    const candidate = path.join(currentRoot, ...resolvedParts, seg);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        symlinksFollowed += 1;
        if (symlinksFollowed > maxDepth) {
          throw new Error(
            `Exceeded symlink resolution depth resolving "${path.join(initialRoot, ...initialSegments)}".`
          );
        }
        const rawTarget = fs.readlinkSync(candidate);
        const splitTarget =
          process.platform === "win32"
            ? rawTarget.split(/[\\/]/)
            : rawTarget.split("/");
        if (path.isAbsolute(rawTarget)) {
          const targetRoot = path.parse(rawTarget).root;
          currentRoot = targetRoot;
          resolvedParts = [];
          virtualParts = [];
          const tail = rawTarget.slice(targetRoot.length);
          const tailSegs =
            process.platform === "win32"
              ? tail.split(/[\\/]/)
              : tail.split("/");
          pending.unshift(...tailSegs);
        } else {
          pending.unshift(...splitTarget);
        }
        continue;
      }
      resolvedParts.push(seg);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        virtualParts.push(seg);
        continue;
      }
      throw err;
    }
  }

  const base = path.join(currentRoot, ...resolvedParts);
  let realBase = base;
  try {
    realBase = fs.realpathSync(base);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }
  return virtualParts.length === 0
    ? realBase
    : path.join(realBase, ...virtualParts);
}

function resolvePathFollowingSymlinks(
  targetPath: string,
  maxDepth = 40
): string {
  const raw = preserveSymlinkAbsPath(targetPath);
  const root = path.parse(raw).root;
  const tail = raw.slice(root.length);
  const segments =
    process.platform === "win32" ? tail.split(/[\\/]/) : tail.split("/");
  return resolvePathComponents(root, segments, maxDepth);
}

function resolveTargetFromPhysicalDir(
  physicalDir: string,
  rawTarget: string,
  maxDepth = 40
): string {
  if (path.isAbsolute(rawTarget)) {
    return resolvePathFollowingSymlinks(rawTarget, maxDepth);
  }
  const realDir = resolvePathFollowingSymlinks(physicalDir, maxDepth);
  const root = path.parse(realDir).root;
  const baseSegs = realDir
    .slice(root.length)
    .split(path.sep)
    .filter(Boolean);
  const targetSegs =
    process.platform === "win32"
      ? rawTarget.split(/[\\/]/)
      : rawTarget.split("/");
  return resolvePathComponents(root, [...baseSegs, ...targetSegs], maxDepth);
}

export function resolveGitWorktreeRoot(dir: string): string {
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) {
    return resolved;
  }
  const top = runGit(resolved, ["rev-parse", "--show-toplevel"]);
  if (!top) {
    return resolved;
  }
  const trimmed = top.replace(/[\r\n]+$/, "");
  if (!trimmed) {
    return resolved;
  }
  const topResolved = path.resolve(trimmed);
  return fs.existsSync(topResolved) ? topResolved : resolved;
}

function resolveComparableWorktreeRoot(dir: string): string {
  const root = resolveGitWorktreeRoot(dir);
  return fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
}

function isRegularFileInGitRef(
  repoDir: string,
  baseRef: string,
  relPath: string
): boolean {
  const out = runGit(repoDir, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    baseRef,
    "--",
    relPath,
  ]);
  return out !== null && /^100(?:644|755) blob /.test(out);
}

function resolveGitBaseRef(
  repoRoot: string,
  baselineGitHead: string | null | undefined,
  baselineInGitRepo?: boolean
): { baseRef: string | null; missingBaseline: boolean } {
  if (baselineGitHead === null || baselineInGitRepo === false) {
    return { baseRef: null, missingBaseline: false };
  }
  if (typeof baselineGitHead === "string") {
    const verified = runGit(repoRoot, [
      "rev-parse",
      "--verify",
      `${baselineGitHead}^{commit}`,
    ]);
    if (verified === null) {
      return { baseRef: null, missingBaseline: true };
    }
    return { baseRef: baselineGitHead, missingBaseline: false };
  }
  return { baseRef: hasGitHead(repoRoot) ? "HEAD" : null, missingBaseline: false };
}

function workingSymlinkChainMatches(
  repoRoot: string,
  chain: ReadonlyArray<{ relPath: string; target: string }>
): boolean {
  if (chain.length === 0) {
    return false;
  }
  try {
    for (const hop of chain) {
      const workingAbs = path.join(repoRoot, hop.relPath);
      const stat = fs.lstatSync(workingAbs);
      if (
        !stat.isSymbolicLink() ||
        fs.readlinkSync(workingAbs) !== hop.target
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function extractConfiguredRepoRelPath(
  realRepoDir: string,
  targetPath: string,
  maxDepth = 40,
  options: { allowDotDot?: boolean } = {}
): string | null {
  const raw = preserveSymlinkAbsPath(targetPath);
  let currentRoot = path.parse(raw).root;
  let resolvedParts: string[] = [];
  const pending = (
    process.platform === "win32"
      ? raw.slice(currentRoot.length).split(/[\\/]/)
      : raw.slice(currentRoot.length).split("/")
  ).filter((s) => s.length > 0 && s !== ".");
  let symlinksFollowed = 0;

  const checkDirMatch = (): string | null => {
    const dirNow = path.join(currentRoot, ...resolvedParts);
    try {
      if (fs.realpathSync(dirNow) === realRepoDir) {
        if (pending.length === 0) {
          return "";
        }
        if (
          options.allowDotDot ? pending[0] !== ".." : !pending.includes("..")
        ) {
          return pending.join("/");
        }
      }
    } catch {
      // Directory doesn't exist yet; continue traversal.
    }
    return null;
  };

  while (pending.length > 0) {
    const matched = checkDirMatch();
    if (matched !== null) {
      return matched;
    }

    const seg = pending.shift()!;
    if (seg === "..") {
      if (resolvedParts.length > 0) {
        resolvedParts.pop();
      }
      continue;
    }

    const candidate = path.join(currentRoot, ...resolvedParts, seg);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        symlinksFollowed += 1;
        if (symlinksFollowed > maxDepth) {
          return null;
        }
        const rawTarget = fs.readlinkSync(candidate);
        const splitTarget = (
          process.platform === "win32"
            ? rawTarget.split(/[\\/]/)
            : rawTarget.split("/")
        ).filter((s) => s.length > 0 && s !== ".");
        if (path.isAbsolute(rawTarget)) {
          const targetRoot = path.parse(rawTarget).root;
          currentRoot = targetRoot;
          resolvedParts = [];
          const tail = rawTarget.slice(targetRoot.length);
          const tailSegs = (
            process.platform === "win32" ? tail.split(/[\\/]/) : tail.split("/")
          ).filter((s) => s.length > 0 && s !== ".");
          pending.unshift(...tailSegs);
        } else {
          pending.unshift(...splitTarget);
        }
        continue;
      }
      resolvedParts.push(seg);
    } catch {
      return null;
    }
  }
  return checkDirMatch();
}

function classifyAbsoluteGitSymlinkTarget(
  realRepoDir: string,
  absTarget: string,
  trailingSegments: readonly string[]
):
  | { insideRepo: true; segments: string[] }
  | { insideRepo: false; externalTarget: string } {
  const rel = extractConfiguredRepoRelPath(realRepoDir, absTarget, 40, {
    allowDotDot: true,
  });
  if (rel !== null) {
    const segments = [
      ...(rel ? splitPosixTargetSegments(rel) : []),
      ...trailingSegments,
    ];
    if (segments.length > 0 && segments[0] !== "..") {
      return { insideRepo: true, segments };
    }
  }
  return {
    insideRepo: false,
    externalTarget: appendExternalTargetSuffix(
      absTarget,
      trailingSegments.join("/")
    ),
  };
}

function loadExternalSymlinkPolicyTarget(
  repoRoot: string,
  resolved: Extract<GitTreeFileResolution, { kind: "external_symlink" }>
): RepoGateConfig {
  const lastHop = resolved.chain[resolved.chain.length - 1]!;
  const basePhysicalDir =
    path.isAbsolute(resolved.target) ||
    resolved.target === ".." ||
    resolved.target.startsWith("../")
      ? repoRoot
      : resolvePathFollowingSymlinks(
          path.dirname(path.join(repoRoot, lastHop.relPath))
        );
  const resolvedExternalTarget = resolveTargetFromPhysicalDir(
    basePhysicalDir,
    resolved.target
  );
  return readPolicyFile(resolvedExternalTarget);
}

function resolveUserPolicyInRepoAtRef(
  repoRoot: string,
  ref: string | null,
  candidatePath: string,
  source: string,
  unchangedExternalFallback: UserGatePolicyLoadResult | null = null
): {
  layer: UserGatePolicyLoadResult | null;
  relPath?: string;
  error?: string;
} | undefined {
  const realRepoDir = fs.realpathSync(repoRoot);
  const evaluateRelPath = (
    rel: string
  ): {
    layer: UserGatePolicyLoadResult | null;
    relPath?: string;
    error?: string;
  } => {
    if (ref === null) {
      return { layer: null, relPath: rel };
    }
    const resolved = readGitFileOrExternalLink(repoRoot, ref, rel);
    if (resolved.kind === "missing") {
      return { layer: null, relPath: rel };
    }
    if (resolved.kind === "error" || resolved.kind === "unresolvable_symlink") {
      return { layer: null, relPath: rel, error: resolved.error };
    }
    if (resolved.kind === "external_symlink") {
      if (workingSymlinkChainMatches(repoRoot, resolved.chain)) {
        return { layer: unchangedExternalFallback, relPath: rel };
      }
      try {
        const config = loadExternalSymlinkPolicyTarget(repoRoot, resolved);
        return {
          layer: {
            config,
            source,
            filePath: candidatePath,
          },
          relPath: rel,
        };
      } catch (err) {
        return {
          layer: null,
          relPath: rel,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    try {
      const parsed = RepoGateConfigSchema.parse(JSON.parse(resolved.content));
      validateAntiBypassPatterns(parsed.antiBypassPatterns, `${ref}:${rel}`);
      return {
        layer: {
          config: parsed,
          source,
          filePath: candidatePath,
        },
        relPath: rel,
      };
    } catch (err) {
      return {
        layer: null,
        relPath: rel,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const configuredRel = extractConfiguredRepoRelPath(realRepoDir, candidatePath);
  if (configuredRel !== null && configuredRel.length > 0) {
    return evaluateRelPath(configuredRel);
  }

  const checkPath = (
    targetPath: string,
    followLeafSymlink: boolean
  ): {
    layer: UserGatePolicyLoadResult | null;
    relPath?: string;
    error?: string;
  } | undefined => {
    const checkedPath = followLeafSymlink
      ? resolvePathFollowingSymlinks(targetPath)
      : path.join(
          resolvePathFollowingSymlinks(path.dirname(targetPath)),
          path.basename(targetPath)
        );
    if (!isPathInsideDir(realRepoDir, checkedPath)) {
      return undefined;
    }
    const rawRel = path.relative(realRepoDir, checkedPath);
    const rel = process.platform === "win32" ? rawRel.replace(/\\/g, "/") : rawRel;
    return evaluateRelPath(rel);
  };

  const byConfiguredPath = checkPath(candidatePath, false);
  if (byConfiguredPath !== undefined) {
    return byConfiguredPath;
  }
  return checkPath(candidatePath, true);
}

interface GitWorktreeEntry {
  path: string;
  head: string | null;
  bare: boolean;
}

function listGitWorktrees(dir: string): GitWorktreeEntry[] | null {
  const res = runGitStrict(dir, ["worktree", "list", "--porcelain", "-z"]);
  if (!res.ok) {
    return null;
  }
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };
  for (const record of res.stdout.split("\0")) {
    if (record === "") {
      flush();
      continue;
    }
    if (record.startsWith("worktree ")) {
      flush();
      const rawWt = record.slice("worktree ".length);
      if (!rawWt) {
        continue;
      }
      current = {
        path: fs.existsSync(rawWt)
          ? fs.realpathSync(rawWt)
          : path.resolve(rawWt),
        head: null,
        bare: false,
      };
      continue;
    }
    if (!current) {
      continue;
    }
    if (record.startsWith("HEAD ")) {
      const sha = record.slice("HEAD ".length);
      current.head = sha && !/^0+$/.test(sha) ? sha : null;
    } else if (record === "bare") {
      current.bare = true;
    }
  }
  flush();
  return entries;
}

function listGitWorktreePaths(dir: string): string[] | null {
  const entries = listGitWorktrees(dir);
  if (!entries) {
    return null;
  }
  return [...new Set(entries.map((entry) => entry.path))];
}

/** Captures immutable pre-execution gate baselines (user policy, starting commit, repo policy) before spawning an executor. */
export function captureGateBaseline(
  repoDir: string,
  options: Pick<PolicyResolutionOptions, "marshaiHome" | "env"> = {},
  captureOptions: { isolatedWorktree?: boolean } = {}
): Pick<
  PolicyResolutionOptions,
  | "baselineUserPolicy"
  | "baselineCommittedUserPolicy"
  | "baselineUserPolicyRelPath"
  | "baselineGitHead"
  | "baselineRepoPolicy"
  | "baselineInGitRepo"
  | "baselineLoadErrors"
  | "baselineWorktreePaths"
  | "baselineWorktreeHeads"
  | "baselineRepoRoot"
> {
  const repoRoot = resolveGitWorktreeRoot(repoDir);
  const baselineInGitRepo = isGitRepository(repoRoot);
  const headRaw = baselineInGitRepo
    ? runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])
    : null;
  const baselineGitHead = baselineInGitRepo
    ? headRaw
      ? headRaw.replace(/[\r\n]+$/, "")
      : null
    : undefined;

  let baselineWorktreePaths: string[] | undefined;
  let baselineWorktreeHeads: Record<string, string | null> | undefined;
  if (captureOptions.isolatedWorktree && baselineInGitRepo) {
    const worktrees = listGitWorktrees(repoRoot);
    if (worktrees) {
      baselineWorktreePaths = [...new Set(worktrees.map((w) => w.path))];
      baselineWorktreeHeads = {};
      for (const wt of worktrees) {
        if (!wt.bare) {
          baselineWorktreeHeads[wt.path] = wt.head;
        }
      }
    }
  }

  const baselineLoadErrors: string[] = [];

  let baselineUserPolicy: UserGatePolicyLoadResult | null | undefined;
  try {
    baselineUserPolicy = loadUserGatePolicy(options);
  } catch (err) {
    baselineUserPolicy = undefined;
    baselineLoadErrors.push(
      `baseline user gate policy failed to load at task launch: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let baselineCommittedUserPolicy: UserGatePolicyLoadResult | null | undefined;
  let baselineUserPolicyRelPath: string | undefined;
  if (baselineInGitRepo) {
    try {
      const configured = getConfiguredUserPolicyLocation(options);
      const candidatePath =
        baselineUserPolicy?.filePath ?? configured.filePath;
      if (candidatePath) {
        const res = resolveUserPolicyInRepoAtRef(
          repoRoot,
          typeof baselineGitHead === "string" ? baselineGitHead : null,
          candidatePath,
          configured.source,
          baselineUserPolicy ?? null
        );
        if (res) {
          baselineUserPolicyRelPath = res.relPath;
          if (typeof baselineGitHead === "string") {
            if (res.error) {
              baselineLoadErrors.push(
                `baseline committed user gate policy failed to load at task launch: ${res.error}`
              );
            } else {
              baselineCommittedUserPolicy = res.layer;
            }
          }
        }
      }
    } catch (err) {
      baselineCommittedUserPolicy = undefined;
      baselineLoadErrors.push(
        `baseline committed user gate policy failed to load at task launch: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  let baselineRepoPolicy: RepoGateConfig | null | undefined;
  if (!captureOptions.isolatedWorktree) {
    try {
      baselineRepoPolicy = loadRepoGateConfig(repoRoot);
    } catch (err) {
      baselineRepoPolicy = undefined;
      baselineLoadErrors.push(
        `baseline ${GATE_CONFIG_FILENAME} failed to load at task launch: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return {
    baselineUserPolicy,
    baselineCommittedUserPolicy,
    baselineUserPolicyRelPath,
    baselineGitHead,
    baselineRepoPolicy,
    baselineInGitRepo,
    ...(baselineInGitRepo ? { baselineRepoRoot: repoRoot } : {}),
    ...(baselineWorktreePaths !== undefined ? { baselineWorktreePaths } : {}),
    ...(baselineWorktreeHeads !== undefined ? { baselineWorktreeHeads } : {}),
    ...(baselineLoadErrors.length > 0 ? { baselineLoadErrors } : {}),
  };
}

/** Monotonic ratchet detector: compares effective baseline/HEAD vs working and staged policies and guards committed test/gate boundaries. */
export function evaluateMonotonicRatchet(
  repoDir: string,
  options: PolicyResolutionOptions = {}
): GateWeakeningReport {
  const resolved = resolveGitWorktreeRoot(repoDir);
  const anchorToBaseline =
    options.baselineInGitRepo === true &&
    options.baselineRepoRoot &&
    fs.existsSync(options.baselineRepoRoot) &&
    isGitRepository(options.baselineRepoRoot);
  const root = anchorToBaseline
    ? options.baselineRepoRoot!
    : !fs.existsSync(resolved) &&
        options.baselineRepoRoot &&
        fs.existsSync(options.baselineRepoRoot) &&
        isGitRepository(options.baselineRepoRoot)
      ? options.baselineRepoRoot
      : resolved;
  return evaluateMonotonicRatchetAtRoot(root, options);
}

function evaluateMonotonicRatchetAtRoot(
  repoRoot: string,
  options: PolicyResolutionOptions = {}
): GateWeakeningReport {
  const expectedWorktree =
    options.baselineInGitRepo === true ||
    typeof options.baselineGitHead === "string" ||
    options.baselineRepoPolicy !== undefined;

  if (!fs.existsSync(repoRoot)) {
    return {
      detected: false,
      human_approval_required: false,
      violations: expectedWorktree
        ? [`worktree_unavailable: execution directory "${repoRoot}" does not exist`]
        : [],
    };
  }

  const violations: string[] = [];
  if (options.baselineLoadErrors && options.baselineLoadErrors.length > 0) {
    for (const errMsg of options.baselineLoadErrors) {
      violations.push(`baseline_policy_load_error: ${errMsg}`);
    }
  }
  const { baseRef, missingBaseline } = resolveGitBaseRef(
    repoRoot,
    options.baselineGitHead,
    options.baselineInGitRepo
  );
  if (missingBaseline) {
    violations.push(
      `Baseline commit ${options.baselineGitHead} is no longer reachable in git history.`
    );
  }

  const currentHead =
    runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])?.replace(
      /[\r\n]+$/,
      ""
    ) ?? null;
  const ratchetRefs: string[] = [];
  if (baseRef !== null) {
    ratchetRefs.push(baseRef);
  }
  if (currentHead !== null && !ratchetRefs.includes(currentHead)) {
    ratchetRefs.push(currentHead);
  }

  let workingUserLayer: UserGatePolicyLoadResult | null;
  let configuredUserLoc: ReturnType<typeof getConfiguredUserPolicyLocation>;
  let effectiveNoCommitBaseline: EffectiveGatePolicy | null = null;
  let effectiveLaunch: EffectiveGatePolicy | null = null;
  let effectiveCallerCommitted: EffectiveGatePolicy | null = null;
  let activeInRepoUserRelPath: string | undefined =
    options.baselineUserPolicyRelPath;

  const resolveUserLayerAtRef = (
    ref: string | null
  ): {
    layer: UserGatePolicyLoadResult | null;
    relPath?: string;
    error?: string;
  } => {
    const candidatePath =
      workingUserLayer?.filePath ?? configuredUserLoc.filePath;
    if (candidatePath) {
      const resolvedInRepo = resolveUserPolicyInRepoAtRef(
        repoRoot,
        ref,
        candidatePath,
        configuredUserLoc.source,
        workingUserLayer
      );
      if (resolvedInRepo !== undefined) {
        if (!activeInRepoUserRelPath && resolvedInRepo.relPath) {
          activeInRepoUserRelPath = resolvedInRepo.relPath;
        }
        return resolvedInRepo;
      }
    }
    if (options.baselineUserPolicyRelPath) {
      const counterpartPath = path.join(repoRoot, options.baselineUserPolicyRelPath);
      const counterpartRes = resolveUserPolicyInRepoAtRef(
        repoRoot,
        ref,
        counterpartPath,
        configuredUserLoc.source,
        workingUserLayer
      );
      if (counterpartRes !== undefined) {
        return counterpartRes;
      }
    }
    return { layer: workingUserLayer };
  };

  const loadRepoLayerAtRef = (
    ref: string
  ): { layer: RepoGateConfig | null; error?: string } => {
    const headBlob = readGitBlobStrict(repoRoot, ref, GATE_CONFIG_FILENAME);
    if (!headBlob.ok) {
      if (headBlob.isSymlink || headBlob.notRegular) {
        return {
          layer: null,
          error: `Committed "${GATE_CONFIG_FILENAME}" must be a regular file, not a symlink.`,
        };
      }
      if (headBlob.missing) {
        return { layer: null };
      }
      return {
        layer: null,
        error:
          headBlob.error ??
          `Failed to read "${GATE_CONFIG_FILENAME}" at ${ref}.`,
      };
    }
    try {
      const parsedHead = RepoGateConfigSchema.parse(
        JSON.parse(headBlob.content)
      );
      validateAntiBypassPatterns(
        parsedHead.antiBypassPatterns,
        `${ref}:${GATE_CONFIG_FILENAME}`
      );
      return { layer: parsedHead };
    } catch (err) {
      return {
        layer: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const refBaselines: Array<{
    ref: string;
    repoLayer: RepoGateConfig | null;
    repoError?: string;
    userRelPath?: string;
    userError?: string;
    effective: EffectiveGatePolicy;
  }> = [];

  try {
    configuredUserLoc = getConfiguredUserPolicyLocation(options);
    workingUserLayer = loadUserGatePolicy(options);

    for (const ref of ratchetRefs) {
      const loadedRepo = loadRepoLayerAtRef(ref);
      const resolvedUser = resolveUserLayerAtRef(ref);
      const effective = resolvePolicyWithRepoLayer(
        loadedRepo.layer,
        options,
        resolvedUser.layer
      ).policy;
      refBaselines.push({
        ref,
        repoLayer: loadedRepo.layer,
        repoError: loadedRepo.error,
        userRelPath: resolvedUser.relPath,
        userError: resolvedUser.error,
        effective,
      });
    }

    if (baseRef === null) {
      effectiveNoCommitBaseline = resolvePolicyWithRepoLayer(
        null,
        options,
        resolveUserLayerAtRef(null).layer
      ).policy;
    }

    if (
      options.baselineUserPolicy !== undefined ||
      options.baselineRepoPolicy !== undefined
    ) {
      const launchRepoLayer =
        options.baselineRepoPolicy !== undefined
          ? options.baselineRepoPolicy
          : (refBaselines[0]?.repoLayer ?? null);
      const launchUserLayer =
        options.baselineUserPolicy !== undefined
          ? options.baselineUserPolicy
          : resolveUserLayerAtRef(baseRef).layer;
      effectiveLaunch = resolvePolicyWithRepoLayer(
        launchRepoLayer,
        options,
        launchUserLayer
      ).policy;
    }

    if (options.baselineCommittedUserPolicy !== undefined) {
      const callerRepoLayer = refBaselines[0]?.repoLayer ?? null;
      effectiveCallerCommitted = resolvePolicyWithRepoLayer(
        callerRepoLayer,
        options,
        options.baselineCommittedUserPolicy
      ).policy;
    }
  } catch (err) {
    return {
      detected: false,
      human_approval_required: true,
      violations: [
        `policy_load_error: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const workingGatePath = path.join(repoRoot, GATE_CONFIG_FILENAME);
  let workingGatePresent = false;
  try {
    fs.lstatSync(workingGatePath);
    workingGatePresent = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (
        refBaselines.some((b) => b.repoLayer !== null) ||
        (options.baselineRepoPolicy !== undefined &&
          options.baselineRepoPolicy !== null)
      ) {
        violations.push(
          `Deleted ${GATE_CONFIG_FILENAME} that existed at baseline.`
        );
      }
    } else {
      violations.push(
        `Unreadable ${GATE_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  let workingRepoLayer: RepoGateConfig | null = null;
  let workingGateParseFailed = false;
  if (workingGatePresent) {
    try {
      workingRepoLayer = loadRepoGateConfig(repoRoot);
    } catch (err) {
      workingGateParseFailed = true;
      violations.push(
        `Corrupted ${GATE_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const diffCommittedBaselines = (
    effectiveCandidate: EffectiveGatePolicy
  ): void => {
    if (effectiveNoCommitBaseline) {
      diffEffectivePolicies(
        effectiveNoCommitBaseline,
        effectiveCandidate,
        violations
      );
    }
    for (const refBaseline of refBaselines) {
      diffEffectivePolicies(
        refBaseline.effective,
        effectiveCandidate,
        violations
      );
    }
    if (effectiveCallerCommitted) {
      diffEffectivePolicies(
        effectiveCallerCommitted,
        effectiveCandidate,
        violations
      );
    }
  };

  const diffWorkingEffective = (effectiveCandidate: EffectiveGatePolicy): void => {
    diffCommittedBaselines(effectiveCandidate);
    if (effectiveLaunch) {
      diffEffectivePolicies(effectiveLaunch, effectiveCandidate, violations);
    }
  };

  let effectiveWorkingPolicyForUntracked: EffectiveGatePolicy | null = null;
  if (!workingGateParseFailed) {
    const effectiveWorking = resolvePolicyWithRepoLayer(
      workingRepoLayer,
      options,
      workingUserLayer
    ).policy;
    effectiveWorkingPolicyForUntracked = effectiveWorking;
    diffWorkingEffective(effectiveWorking);

    // Also inspect the in-worktree user policy counterpart when MARSHAI_GATE_POLICY points into caller checkout.
    if (options.baselineUserPolicyRelPath) {
      const worktreeUserPath = path.join(
        repoRoot,
        options.baselineUserPolicyRelPath
      );
      if (
        resolvePathFollowingSymlinks(worktreeUserPath) !==
        (workingUserLayer?.filePath
          ? resolvePathFollowingSymlinks(workingUserLayer.filePath)
          : "")
      ) {
        let counterpartLayer: UserGatePolicyLoadResult | null = null;
        let counterpartFailed = false;
        let counterpartChecked = false;
        try {
          fs.lstatSync(worktreeUserPath);
          counterpartChecked = true;
          counterpartLayer = {
            config: readPolicyFile(worktreeUserPath),
            source: `worktree:${options.baselineUserPolicyRelPath}`,
            filePath: worktreeUserPath,
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            if (
              options.baselineCommittedUserPolicy ||
              refBaselines.length > 0
            ) {
              counterpartChecked = true;
              counterpartLayer = null;
            }
          } else {
            counterpartFailed = true;
            violations.push(
              `Corrupted ${options.baselineUserPolicyRelPath}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        if (counterpartChecked && !counterpartFailed) {
          const effectiveCounterpart = resolvePolicyWithRepoLayer(
            workingRepoLayer,
            options,
            counterpartLayer
          ).policy;
          diffCommittedBaselines(effectiveCounterpart);
        }
      }
    }
  }

  // Compare committed baseline policies against current HEAD (when HEAD advanced or repo initialized mid-run),
  // excluding uncommitted caller-checkout tightenings in effectiveLaunch.
  const currentHeadBaseline =
    currentHead !== null
      ? refBaselines.find((b) => b.ref === currentHead)
      : undefined;
  for (const refBaseline of refBaselines) {
    if (refBaseline.userError) {
      violations.push(
        `Corrupted ${refBaseline.userRelPath ?? "user gate policy"} at ${refBaseline.ref}: ${refBaseline.userError}`
      );
    }
  }
  if (
    currentHeadBaseline?.repoError &&
    (baseRef === null || currentHead !== baseRef)
  ) {
    violations.push(
      `Corrupted ${GATE_CONFIG_FILENAME} at ${currentHead}: ${currentHeadBaseline.repoError}`
    );
  }
  if (currentHeadBaseline && currentHead !== baseRef) {
    if (effectiveNoCommitBaseline) {
      diffEffectivePolicies(
        effectiveNoCommitBaseline,
        currentHeadBaseline.effective,
        violations
      );
    }
    const baseBaseline =
      baseRef !== null ? refBaselines.find((b) => b.ref === baseRef) : undefined;
    if (baseBaseline) {
      diffEffectivePolicies(
        baseBaseline.effective,
        currentHeadBaseline.effective,
        violations
      );
    }
    if (effectiveCallerCommitted) {
      diffEffectivePolicies(
        effectiveCallerCommitted,
        currentHeadBaseline.effective,
        violations
      );
    }
  }

  // Inspect staged Git index policies (--cached) independently from working tree.
  let effectiveStagedPolicy: EffectiveGatePolicy | null = null;
  const inGitRepoNow = isGitRepository(repoRoot);
  if (inGitRepoNow) {
    const stagedGateBlob = readGitIndexBlobStrict(repoRoot, GATE_CONFIG_FILENAME);
    let stagedRepoLayer: RepoGateConfig | null = null;
    let stagedPolicyError = false;
    if (!stagedGateBlob.ok && stagedGateBlob.isSymlink) {
      stagedPolicyError = true;
      violations.push(
        `Corrupted staged ${GATE_CONFIG_FILENAME}: must be a regular file, not a symlink.`
      );
    } else if (!stagedGateBlob.ok && !stagedGateBlob.missing) {
      stagedPolicyError = true;
      violations.push(
        `Unreadable staged ${GATE_CONFIG_FILENAME}: ${stagedGateBlob.error ?? "read failed"}`
      );
    } else if (stagedGateBlob.ok) {
      try {
        stagedRepoLayer = RepoGateConfigSchema.parse(
          JSON.parse(stagedGateBlob.content)
        );
        validateAntiBypassPatterns(
          stagedRepoLayer.antiBypassPatterns,
          `INDEX:${GATE_CONFIG_FILENAME}`
        );
      } catch (err) {
        stagedPolicyError = true;
        violations.push(
          `Corrupted staged ${GATE_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    let stagedUserLayer: UserGatePolicyLoadResult | null = workingUserLayer;
    let hasStagedUserEntry = false;
    if (activeInRepoUserRelPath) {
      const stagedUserRes = readGitIndexFileOrExternalLink(
        repoRoot,
        activeInRepoUserRelPath
      );
      if (stagedUserRes.kind === "error") {
        stagedPolicyError = true;
        violations.push(
          `Unreadable staged ${activeInRepoUserRelPath}: ${stagedUserRes.error}`
        );
      } else if (stagedUserRes.kind === "unresolvable_symlink") {
        stagedPolicyError = true;
        violations.push(
          `Corrupted staged ${activeInRepoUserRelPath}: ${stagedUserRes.error}`
        );
      } else if (stagedUserRes.kind === "content") {
        hasStagedUserEntry = true;
        try {
          const parsedStagedUser = RepoGateConfigSchema.parse(
            JSON.parse(stagedUserRes.content)
          );
          validateAntiBypassPatterns(
            parsedStagedUser.antiBypassPatterns,
            `INDEX:${activeInRepoUserRelPath}`
          );
          stagedUserLayer = {
            config: parsedStagedUser,
            source: `index:${activeInRepoUserRelPath}`,
            filePath: path.join(repoRoot, activeInRepoUserRelPath),
          };
        } catch (err) {
          stagedPolicyError = true;
          violations.push(
            `Corrupted staged ${activeInRepoUserRelPath}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (stagedUserRes.kind === "external_symlink") {
        hasStagedUserEntry = true;
        if (
          workingUserLayer !== null &&
          workingSymlinkChainMatches(repoRoot, stagedUserRes.chain)
        ) {
          stagedUserLayer = workingUserLayer;
        } else {
          try {
            stagedUserLayer = {
              config: loadExternalSymlinkPolicyTarget(repoRoot, stagedUserRes),
              source: `index:${activeInRepoUserRelPath}`,
              filePath: path.join(repoRoot, activeInRepoUserRelPath),
            };
          } catch (err) {
            stagedPolicyError = true;
            violations.push(
              `Corrupted staged ${activeInRepoUserRelPath}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      } else if (currentHeadBaseline) {
        const wasTrackedInHead =
          readGitFileOrExternalLink(
            repoRoot,
            currentHeadBaseline.ref,
            activeInRepoUserRelPath
          ).kind !== "missing";
        if (wasTrackedInHead) {
          stagedUserLayer = null;
          hasStagedUserEntry = true;
        }
      }
    }

    const stagedGateDeleted =
      !stagedGateBlob.ok &&
      stagedGateBlob.missing &&
      !stagedGateBlob.isSymlink &&
      currentHeadBaseline?.repoLayer !== null &&
      currentHeadBaseline !== undefined;
    if (stagedGateDeleted) {
      violations.push(
        `Deleted staged ${GATE_CONFIG_FILENAME} in Git index.`
      );
    }

    if (
      !stagedPolicyError &&
      (stagedRepoLayer !== null || stagedGateDeleted || hasStagedUserEntry)
    ) {
      const effectiveStaged = resolvePolicyWithRepoLayer(
        stagedRepoLayer,
        options,
        stagedUserLayer
      ).policy;
      effectiveStagedPolicy = effectiveStaged;
      diffCommittedBaselines(effectiveStaged);
    }
  }

  const blobMetricsCache = new Map<string, GitBlobMetricsResult>();

  const inspectRange = (
    fromRef: string,
    toRef: string | "INDEX" | null,
    baselineEffective: EffectiveGatePolicy,
    targetEffective: EffectiveGatePolicy | null = null
  ): void => {
    const diffArgs =
      toRef === "INDEX"
        ? ["diff", "--name-status", "-M", "-z", "--cached", fromRef]
        : toRef !== null
          ? ["diff", "--name-status", "-M", "-z", fromRef, toRef]
          : ["diff", "--name-status", "-M", "-z", fromRef];
    const diffRes = runGitStrict(repoRoot, diffArgs);
    if (!diffRes.ok) {
      violations.push(
        `Unreadable ratchet diff (${diffArgs.join(" ")}): ${diffRes.error}`
      );
      return;
    }
    const nameStatus = parseNameStatusZ(diffRes.stdout);
    if (nameStatus.length === 0) {
      return;
    }

    const bundledChangedInDiff = nameStatus.some(
      (entry) =>
        entry.oldPath === REPO_BUNDLED_POLICY_REL ||
        entry.newPath === REPO_BUNDLED_POLICY_REL
    );

    let isTrackedBundledPolicyPack = false;
    if (!options.bundledPolicyPath && bundledChangedInDiff) {
      let isMarshaiPackageAtFromRef = true;
      const pkgBlob = readGitBlobStrict(repoRoot, fromRef, "package.json");
      if (!pkgBlob.ok && !pkgBlob.missing) {
        isMarshaiPackageAtFromRef = false;
      } else if (pkgBlob.ok) {
        try {
          const pkg = JSON.parse(pkgBlob.content) as { name?: unknown };
          if (typeof pkg.name === "string" && pkg.name !== "@cnj-devs/marshai") {
            isMarshaiPackageAtFromRef = false;
          }
        } catch {
          isMarshaiPackageAtFromRef = false;
        }
      }

      const headBundledBlob = isMarshaiPackageAtFromRef
        ? readGitBlobStrict(repoRoot, fromRef, REPO_BUNDLED_POLICY_REL)
        : { ok: false as const, missing: true };
      let headBundled: EffectiveGatePolicy | null = null;
      if (!headBundledBlob.ok && !headBundledBlob.missing) {
        violations.push(
          `Unreadable ${REPO_BUNDLED_POLICY_REL} at ${fromRef}: ${headBundledBlob.error ?? "read failed"}`
        );
      } else if (headBundledBlob.ok) {
        try {
          const rawJson = JSON.parse(headBundledBlob.content) as Record<
            string,
            unknown
          >;
          if (
            rawJson &&
            typeof rawJson === "object" &&
            !("extends" in rawJson) &&
            "ratchet" in rawJson
          ) {
            headBundled = parseBundledPolicyJson(
              headBundledBlob.content,
              `${fromRef}:${REPO_BUNDLED_POLICY_REL}`
            );
            isTrackedBundledPolicyPack = true;
          }
        } catch {
          headBundled = null;
        }
      }

      if (
        isTrackedBundledPolicyPack &&
        headBundled !== null
      ) {
        if (toRef === "INDEX" || toRef !== null) {
          const toBundledBlob =
            toRef === "INDEX"
              ? readGitIndexBlobStrict(repoRoot, REPO_BUNDLED_POLICY_REL)
              : readGitBlobStrict(repoRoot, toRef, REPO_BUNDLED_POLICY_REL);
          if (!toBundledBlob.ok) {
            if (toBundledBlob.missing) {
              violations.push(
                toBundledBlob.isSymlink
                  ? `Replaced ${REPO_BUNDLED_POLICY_REL} with a non-regular file or symlink.`
                  : `Deleted ${REPO_BUNDLED_POLICY_REL} that existed at baseline.`
              );
            } else {
              violations.push(
                `Unreadable ${REPO_BUNDLED_POLICY_REL} at ${toRef}: ${toBundledBlob.error ?? "read failed"}`
              );
            }
          } else {
            try {
              const toBundled = parseBundledPolicyJson(
                toBundledBlob.content,
                `${toRef}:${REPO_BUNDLED_POLICY_REL}`
              );
              diffEffectivePolicies(
                headBundled,
                toBundled,
                violations,
                REPO_BUNDLED_POLICY_REL
              );
            } catch (err) {
              violations.push(
                `Corrupted ${REPO_BUNDLED_POLICY_REL}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        } else {
          const workingBundledPath = path.join(repoRoot, REPO_BUNDLED_POLICY_REL);
          try {
            const stat = fs.lstatSync(workingBundledPath);
            if (!stat.isFile()) {
              violations.push(
                `Replaced ${REPO_BUNDLED_POLICY_REL} with a non-regular file or symlink.`
              );
            } else {
              try {
                const workingBundled = readBundledPolicyFile(workingBundledPath);
                diffEffectivePolicies(
                  headBundled,
                  workingBundled,
                  violations,
                  REPO_BUNDLED_POLICY_REL
                );
              } catch (err) {
                violations.push(
                  `Corrupted ${REPO_BUNDLED_POLICY_REL}: ${err instanceof Error ? err.message : String(err)}`
                );
              }
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              violations.push(
                `Deleted ${REPO_BUNDLED_POLICY_REL} that existed at baseline.`
              );
            } else {
              violations.push(
                `Unreadable ${REPO_BUNDLED_POLICY_REL}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
      }
    }

    const testPatterns = [
      ...new Set([
        ...baselineEffective.ratchet.testFilePatterns,
        ...(effectiveLaunch?.ratchet.testFilePatterns ?? []),
        ...(effectiveCallerCommitted?.ratchet.testFilePatterns ?? []),
      ]),
    ];
    const gatePatterns = [
      ...new Set([
        ...baselineEffective.ratchet.gateScriptPatterns,
        ...(effectiveLaunch?.ratchet.gateScriptPatterns ?? []),
        ...(effectiveCallerCommitted?.ratchet.gateScriptPatterns ?? []),
      ]),
    ];

    const isCommittedTestFile = (rel: string) =>
      matchesAnyPattern(rel, testPatterns);
    const isProtectedInTargetAsTest = (rel: string) =>
      matchesAnyPattern(
        rel,
        targetEffective?.ratchet.testFilePatterns ?? testPatterns
      );
    const additionTestPatterns = [
      ...new Set([
        ...testPatterns,
        ...(targetEffective?.ratchet.testFilePatterns ?? []),
      ]),
    ];
    const isTargetTestFile = (rel: string) =>
      matchesAnyPattern(rel, additionTestPatterns);
    const isCommittedGateScript = (rel: string) =>
      matchesAnyPattern(rel, gatePatterns);
    const isProtectedInTargetAsGate = (rel: string) =>
      matchesAnyPattern(
        rel,
        targetEffective?.ratchet.gateScriptPatterns ?? gatePatterns
      );
    const additionGatePatterns = [
      ...new Set([
        ...gatePatterns,
        ...(targetEffective?.ratchet.gateScriptPatterns ?? []),
      ]),
    ];
    const isTargetGateScript = (rel: string) =>
      matchesAnyPattern(rel, additionGatePatterns);

    const oldPathsToPrefetch: string[] = [];
    const targetPathsToPrefetch: string[] = [];
    for (const entry of nameStatus) {
      const isAdd = entry.status.startsWith("A");
      const isCopy = entry.status.startsWith("C");
      const isRename = entry.status.startsWith("R");
      const isModify = entry.status.startsWith("M");
      const isTypeChange = entry.status.startsWith("T");
      const targetPath =
        isRename || isCopy ? entry.newPath ?? entry.oldPath : entry.oldPath;
      if (isAdd || isCopy) {
        if (toRef !== null && isTargetTestFile(targetPath)) {
          targetPathsToPrefetch.push(targetPath);
        }
        continue;
      }
      if (!isModify && !isRename && !isTypeChange) {
        continue;
      }
      if (isRename) {
        const testMovedOut =
          isCommittedTestFile(entry.oldPath) &&
          !isProtectedInTargetAsTest(targetPath);
        const gateMovedOut =
          isCommittedGateScript(entry.oldPath) &&
          !isProtectedInTargetAsGate(targetPath);
        if (testMovedOut || gateMovedOut) {
          continue;
        }
      }
      const checkAsTest =
        isCommittedTestFile(entry.oldPath) ||
        isCommittedTestFile(targetPath) ||
        isTargetTestFile(targetPath);
      const checkAsGate =
        isCommittedGateScript(entry.oldPath) ||
        isCommittedGateScript(targetPath) ||
        isTargetGateScript(targetPath);
      if (checkAsTest || checkAsGate) {
        oldPathsToPrefetch.push(entry.oldPath);
        if (toRef !== null) {
          targetPathsToPrefetch.push(targetPath);
        }
      }
    }
    prefetchGitBlobMetrics(repoRoot, fromRef, oldPathsToPrefetch, blobMetricsCache);
    if (toRef !== null) {
      prefetchGitBlobMetrics(repoRoot, toRef, targetPathsToPrefetch, blobMetricsCache);
    }

    for (const entry of nameStatus) {
      const isAdd = entry.status.startsWith("A");
      const isCopy = entry.status.startsWith("C");
      const isDelete = entry.status.startsWith("D");
      const isRename = entry.status.startsWith("R");
      const isModify = entry.status.startsWith("M");
      const isTypeChange = entry.status.startsWith("T");
      const isUnmerged = entry.status.startsWith("U");
      const targetPath =
        isRename || isCopy ? entry.newPath ?? entry.oldPath : entry.oldPath;

      if (isUnmerged) {
        if (
          targetPath === GATE_CONFIG_FILENAME ||
          (isTrackedBundledPolicyPack &&
            targetPath === REPO_BUNDLED_POLICY_REL) ||
          isCommittedTestFile(targetPath) ||
          isTargetTestFile(targetPath) ||
          isCommittedGateScript(targetPath) ||
          isTargetGateScript(targetPath)
        ) {
          violations.push(
            `Unmerged ratchet entry for ${targetPath}: resolve merge conflict before finalizing.`
          );
        }
        continue;
      }

      if (isRename && entry.oldPath === GATE_CONFIG_FILENAME) {
        violations.push(`Renamed ${GATE_CONFIG_FILENAME} -> ${targetPath}.`);
        continue;
      }

      if (
        isRename &&
        isTrackedBundledPolicyPack &&
        entry.oldPath === REPO_BUNDLED_POLICY_REL
      ) {
        violations.push(`Renamed ${REPO_BUNDLED_POLICY_REL} -> ${targetPath}.`);
        continue;
      }

      if (isDelete) {
        if (isCommittedTestFile(entry.oldPath)) {
          violations.push(`Deleted test file: ${entry.oldPath}`);
        }
        if (isCommittedGateScript(entry.oldPath)) {
          violations.push(`Deleted CI/gate script: ${entry.oldPath}`);
        }
        continue;
      }

      if (isRename) {
        const testMovedOut =
          isCommittedTestFile(entry.oldPath) &&
          !isProtectedInTargetAsTest(targetPath);
        const gateMovedOut =
          isCommittedGateScript(entry.oldPath) &&
          !isProtectedInTargetAsGate(targetPath);
        if (testMovedOut) {
          violations.push(
            `Renamed test file outside test boundaries: ${entry.oldPath} -> ${targetPath}`
          );
        }
        if (gateMovedOut) {
          violations.push(
            `Renamed CI/gate script outside boundary: ${entry.oldPath} -> ${targetPath}`
          );
        }
        if (testMovedOut || gateMovedOut) {
          continue;
        }
      }

      if (isAdd || isCopy) {
        if (!isTargetTestFile(targetPath)) {
          continue;
        }
        let addedSkipped = 0;
        if (toRef === "INDEX" || toRef !== null) {
          const cachedAdded =
            blobMetricsCache.get(getBlobCacheKey(toRef, targetPath)) ??
            summarizeGitBlobResult(
              toRef === "INDEX"
                ? readGitIndexBlobStrict(repoRoot, targetPath)
                : readGitBlobStrict(repoRoot, toRef, targetPath),
              targetPath
            );
          if (!cachedAdded.ok) {
            if (!cachedAdded.missing) {
              violations.push(
                `Unreadable ratchet target ${targetPath} at ${toRef}: ${cachedAdded.error ?? "read failed"}`
              );
            }
            continue;
          }
          addedSkipped = cachedAdded.skippedTests;
        } else {
          const absTarget = path.join(repoRoot, targetPath);
          try {
            const targetStat = fs.lstatSync(absTarget);
            if (!targetStat.isFile()) {
              continue;
            }
            if (targetStat.size > GIT_MAX_BUFFER_BYTES) {
              violations.push(
                `Uninspected ratchet target ${targetPath}: file size (${targetStat.size} bytes) exceeds ratchet inspection limit.`
              );
              continue;
            }
            const summary = summarizeBlobContent(
              fs.readFileSync(absTarget, "utf8"),
              targetPath
            );
            if (summary.ok) {
              addedSkipped = summary.skippedTests;
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              violations.push(
                `Unreadable ratchet target ${targetPath}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
            continue;
          }
        }
        if (addedSkipped > 0) {
          violations.push(
            `Added skipped/todo test(s) in ${targetPath} (0 -> ${addedSkipped}).`
          );
        }
        continue;
      }

      if (isModify || isRename || isTypeChange) {
        const checkAsTest =
          isCommittedTestFile(entry.oldPath) ||
          isCommittedTestFile(targetPath) ||
          isTargetTestFile(targetPath);
        const checkAsGate =
          isCommittedGateScript(entry.oldPath) ||
          isCommittedGateScript(targetPath) ||
          isTargetGateScript(targetPath);

        if (!checkAsTest && !checkAsGate) {
          continue;
        }

        const oldMetrics =
          blobMetricsCache.get(getBlobCacheKey(fromRef, entry.oldPath)) ??
          summarizeGitBlobResult(
            readGitBlobStrict(repoRoot, fromRef, entry.oldPath),
            entry.oldPath
          );
        if (!oldMetrics.ok) {
          if (!oldMetrics.missing) {
            violations.push(
              `Unreadable ratchet baseline for ${entry.oldPath} at ${fromRef}: ${oldMetrics.error ?? "read failed"}`
            );
          }
          continue;
        }

        let newMetrics: Extract<GitBlobMetricsResult, { ok: true }>;
        if (toRef === "INDEX" || toRef !== null) {
          const cachedNew =
            blobMetricsCache.get(getBlobCacheKey(toRef, targetPath)) ??
            summarizeGitBlobResult(
              toRef === "INDEX"
                ? readGitIndexBlobStrict(repoRoot, targetPath)
                : readGitBlobStrict(repoRoot, toRef, targetPath),
              targetPath
            );
          if (!cachedNew.ok) {
            if (cachedNew.missing) {
              if (cachedNew.isSymlink) {
                violations.push(
                  `Replaced ${checkAsTest ? "test file" : "gate script"} ${targetPath} with a non-regular file or symlink.`
                );
              } else {
                if (checkAsTest) {
                  violations.push(`Deleted test file: ${targetPath}`);
                }
                if (checkAsGate) {
                  violations.push(`Deleted CI/gate script: ${targetPath}`);
                }
              }
            } else {
              violations.push(
                `Unreadable ratchet target ${targetPath} at ${toRef}: ${cachedNew.error ?? "read failed"}`
              );
            }
            continue;
          }
          newMetrics = cachedNew;
        } else {
          const absTarget = path.join(repoRoot, targetPath);
          let targetStat: fs.Stats;
          try {
            targetStat = fs.lstatSync(absTarget);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              if (checkAsTest) {
                violations.push(`Deleted test file: ${targetPath}`);
              }
              if (checkAsGate) {
                violations.push(`Deleted CI/gate script: ${targetPath}`);
              }
            } else {
              violations.push(
                `Unreadable ratchet target ${targetPath}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
            continue;
          }
          if (!targetStat.isFile()) {
            violations.push(
              `Replaced ${checkAsTest ? "test file" : "gate script"} ${targetPath} with a non-regular file or symlink.`
            );
            continue;
          }
          if (targetStat.size > GIT_MAX_BUFFER_BYTES) {
            violations.push(
              `Uninspected ratchet target ${targetPath}: file size (${targetStat.size} bytes) exceeds ratchet inspection limit.`
            );
            continue;
          }
          try {
            const summary = summarizeBlobContent(
              fs.readFileSync(absTarget, "utf8"),
              targetPath
            );
            if (!summary.ok) {
              continue;
            }
            newMetrics = summary;
          } catch (err) {
            violations.push(
              `Unreadable ratchet target ${targetPath}: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
        }

        if (checkAsTest) {
          if (newMetrics.testAssertions < oldMetrics.testAssertions) {
            violations.push(
              `Reduced assertion count in ${targetPath} (${oldMetrics.testAssertions} -> ${newMetrics.testAssertions}).`
            );
          }

          if (newMetrics.skippedTests > oldMetrics.skippedTests) {
            violations.push(
              `Added skipped/todo test(s) in ${targetPath} (${oldMetrics.skippedTests} -> ${newMetrics.skippedTests}).`
            );
          }
        }
        if (checkAsGate) {
          if (newMetrics.gateChecks < oldMetrics.gateChecks) {
            violations.push(
              `Reduced check/failure assertions in gate script ${targetPath} (${oldMetrics.gateChecks} -> ${newMetrics.gateChecks}).`
            );
          }
        }
      }
    }
  };

  for (const refBaseline of refBaselines) {
    inspectRange(
      refBaseline.ref,
      null,
      refBaseline.effective,
      effectiveWorkingPolicyForUntracked
    );
    inspectRange(
      refBaseline.ref,
      "INDEX",
      refBaseline.effective,
      effectiveStagedPolicy
    );
  }
  if (inGitRepoNow && baseRef === null && effectiveNoCommitBaseline !== null) {
    const emptyTree = getEmptyTreeHash(repoRoot);
    inspectRange(
      emptyTree,
      null,
      effectiveNoCommitBaseline,
      effectiveWorkingPolicyForUntracked
    );
    inspectRange(
      emptyTree,
      "INDEX",
      effectiveNoCommitBaseline,
      effectiveStagedPolicy
    );
    if (currentHead !== null) {
      inspectRange(
        emptyTree,
        currentHead,
        effectiveNoCommitBaseline,
        currentHeadBaseline?.effective ?? null
      );
    }
  }
  if (baseRef !== null && currentHead !== null && currentHead !== baseRef) {
    const baseBaseline = refBaselines.find((b) => b.ref === baseRef);
    if (baseBaseline) {
      inspectRange(
        baseRef,
        currentHead,
        baseBaseline.effective,
        currentHeadBaseline?.effective ?? null
      );
    }
  }

  // Check newly added untracked test files against a zero-skip baseline.
  if (inGitRepoNow) {
    const untrackedTestPatterns = [
      ...new Set([
        ...refBaselines.flatMap((b) => b.effective.ratchet.testFilePatterns),
        ...(effectiveNoCommitBaseline?.ratchet.testFilePatterns ?? []),
        ...(effectiveLaunch?.ratchet.testFilePatterns ?? []),
        ...(effectiveCallerCommitted?.ratchet.testFilePatterns ?? []),
        ...(effectiveWorkingPolicyForUntracked?.ratchet.testFilePatterns ?? []),
      ]),
    ];
    if (untrackedTestPatterns.length > 0) {
      const untrackedRes = runGitStrict(repoRoot, [
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
      ]);
      if (!untrackedRes.ok) {
        violations.push(
          `Unreadable untracked test enumeration: ${untrackedRes.error}`
        );
      } else {
        for (const rel of splitNulPaths(untrackedRes.stdout)) {
          if (!matchesAnyPattern(rel, untrackedTestPatterns)) {
            continue;
          }
          const absTarget = path.join(repoRoot, rel);
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(absTarget);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              violations.push(
                `Unreadable untracked test file ${rel}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
            continue;
          }
          if (!stat.isFile()) {
            continue;
          }
          if (stat.size > GIT_MAX_BUFFER_BYTES) {
            violations.push(
              `Uninspected untracked test file ${rel}: file size (${stat.size} bytes) exceeds ratchet inspection limit.`
            );
            continue;
          }
          let content: string;
          try {
            content = fs.readFileSync(absTarget, "utf8");
          } catch (err) {
            violations.push(
              `Unreadable untracked test file ${rel}: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
          if (content.includes("\0")) {
            continue;
          }
          const skipped = countMatches(
            stripCommentsAndStrings(content, rel),
            SKIPPED_TEST_PATTERN
          );
          if (skipped > 0) {
            violations.push(
              `Added skipped/todo test(s) in ${rel} (0 -> ${skipped}).`
            );
          }
        }
      }
    }
  }

  const uniqueViolations = [...new Set(violations)];
  return {
    detected: uniqueViolations.length > 0,
    human_approval_required: uniqueViolations.length > 0,
    violations: uniqueViolations,
  };
}

interface GateDiffRange {
  from: string;
  to?: string;
  cached?: boolean;
}

function recordPatternMatches(
  source: string,
  line: string,
  compiledPatterns: ReadonlyArray<{ raw: string; regex: RegExp }>,
  patternHits: string[],
  maxHits: number
): void {
  for (const { raw, regex } of compiledPatterns) {
    if (regex.test(line)) {
      const tag = `${source} matches /${raw}/`;
      if (!patternHits.includes(tag)) {
        patternHits.push(tag);
        if (patternHits.length >= maxHits) {
          return;
        }
      }
    }
  }
}

function scanAddedDiffLinesForPatterns(
  repoDir: string,
  diffRanges: readonly GateDiffRange[],
  untrackedFiles: readonly string[],
  compiledPatterns: ReadonlyArray<{ raw: string; regex: RegExp }>,
  maxHits = 5,
  errors?: string[]
): string[] {
  if (compiledPatterns.length === 0 || maxHits <= 0) {
    return [];
  }
  const patternHits: string[] = [];

  for (const range of diffRanges) {
    if (patternHits.length >= maxHits) {
      break;
    }
    const args = range.cached
      ? ["-c", "core.quotePath=false", "diff", "-U0", "--cached", range.from]
      : range.to !== undefined
        ? ["-c", "core.quotePath=false", "diff", "-U0", range.from, range.to]
        : ["-c", "core.quotePath=false", "diff", "-U0", range.from];
    const diffRes = runGitStrict(repoDir, args);
    if (!diffRes.ok) {
      errors?.push(`${args.join(" ")}: ${diffRes.error}`);
      continue;
    }
    const rawDiff = diffRes.stdout;
    let currentFile = "git-diff";
    let start = 0;
    while (start <= rawDiff.length) {
      const nlIdx = rawDiff.indexOf("\n", start);
      const end = nlIdx === -1 ? rawDiff.length : nlIdx;
      const line =
        end > start && rawDiff.charCodeAt(end - 1) === 13
          ? rawDiff.slice(start, end - 1)
          : rawDiff.slice(start, end);
      start = end + 1;
      if (nlIdx === -1 && line.length === 0) {
        break;
      }

      if (line.startsWith("+++ b/")) {
        currentFile = line.slice("+++ b/".length);
        continue;
      }
      if (
        line.startsWith("+++ ") ||
        line.startsWith("--- ") ||
        line.startsWith("@@ ")
      ) {
        continue;
      }
      if (line.startsWith("+")) {
        recordPatternMatches(
          currentFile,
          line.slice(1),
          compiledPatterns,
          patternHits,
          maxHits
        );
        if (patternHits.length >= maxHits) {
          break;
        }
      }
    }
  }

  if (compiledPatterns.length > 0 && patternHits.length < maxHits) {
    for (const rel of untrackedFiles) {
      if (patternHits.length >= maxHits) {
        break;
      }
      const absPath = path.join(repoDir, rel);
      if (!fs.existsSync(absPath)) {
        continue;
      }
      try {
        const stat = fs.lstatSync(absPath);
        if (!stat.isFile() || stat.size > 256 * 1024) {
          continue;
        }
        const content = fs.readFileSync(absPath, "utf8");
        if (content.includes("\0")) {
          continue;
        }
        let start = 0;
        while (start <= content.length) {
          const nlIdx = content.indexOf("\n", start);
          const end = nlIdx === -1 ? content.length : nlIdx;
          const line =
            end > start && content.charCodeAt(end - 1) === 13
              ? content.slice(start, end - 1)
              : content.slice(start, end);
          start = end + 1;
          if (nlIdx === -1 && line.length === 0) {
            break;
          }
          recordPatternMatches(
            rel,
            line,
            compiledPatterns,
            patternHits,
            maxHits
          );
          if (patternHits.length >= maxHits) {
            break;
          }
        }
      } catch {
        // Skip unreadable untracked paths cleanly.
      }
    }
  }

  return patternHits;
}

function getNumstatByPath(
  repoDir: string,
  fromRef?: string,
  options: { toRef?: string; cached?: boolean; errors?: string[] } = {}
): Map<string, number> {
  const args = options.cached
    ? ["diff", "--numstat", "-z", "--cached", ...(fromRef ? [fromRef] : [])]
    : options.toRef !== undefined && fromRef !== undefined
      ? ["diff", "--numstat", "-z", fromRef, options.toRef]
      : fromRef !== undefined
        ? ["diff", "--numstat", "-z", fromRef]
        : ["diff", "--numstat", "-z"];
  const res = runGitStrict(repoDir, args);
  const byPath = new Map<string, number>();
  if (!res.ok) {
    options.errors?.push(`${args.join(" ")}: ${res.error}`);
    return byPath;
  }
  const parts = res.stdout.split("\0");
  let idx = 0;
  while (idx < parts.length) {
    const rec = parts[idx];
    if (!rec) {
      idx += 1;
      continue;
    }
    const firstTab = rec.indexOf("\t");
    const secondTab = firstTab >= 0 ? rec.indexOf("\t", firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      idx += 1;
      continue;
    }
    const added = Number.parseInt(rec.slice(0, firstTab), 10);
    const deleted = Number.parseInt(rec.slice(firstTab + 1, secondTab), 10);
    const tail = rec.slice(secondTab + 1);
    let rawPath: string;
    if (tail === "") {
      const oldPath = parts[idx + 1] ?? "";
      const newPath = parts[idx + 2] ?? "";
      rawPath = newPath || oldPath;
      idx += 3;
    } else {
      rawPath = tail;
      idx += 1;
    }
    const normalized = normalizeMatchPath(rawPath);
    if (!normalized) {
      continue;
    }
    const lines =
      (!Number.isNaN(added) ? added : 0) +
      (!Number.isNaN(deleted) ? deleted : 0);
    byPath.set(normalized, (byPath.get(normalized) ?? 0) + lines);
  }
  return byPath;
}

function gateDiffRangeKey(range: GateDiffRange): string {
  return `${range.from}\0${range.to ?? ""}\0${range.cached ? "1" : "0"}`;
}

function countGitChangedLines(
  repoDir: string,
  baseRef: string,
  currentHead: string | null,
  untrackedFiles: readonly string[],
  nonEmptyRangeKeys?: ReadonlySet<string>,
  errors?: string[]
): number {
  const hasRange = (
    fromRef: string,
    opts: { toRef?: string; cached?: boolean } = {}
  ): boolean =>
    !nonEmptyRangeKeys ||
    nonEmptyRangeKeys.has(
      gateDiffRangeKey({
        from: fromRef,
        ...(opts.toRef !== undefined ? { to: opts.toRef } : {}),
        ...(opts.cached ? { cached: true } : {}),
      })
    );
  const netWorkingMap = hasRange(baseRef)
    ? getNumstatByPath(repoDir, baseRef, { errors })
    : new Map<string, number>();
  const netStagedMap = hasRange(baseRef, { cached: true })
    ? getNumstatByPath(repoDir, baseRef, { cached: true, errors })
    : new Map<string, number>();

  const hasCommittedHead = currentHead !== null && currentHead !== baseRef;
  const committedMap =
    hasCommittedHead && hasRange(baseRef, { toRef: currentHead })
      ? getNumstatByPath(repoDir, baseRef, { toRef: currentHead, errors })
      : new Map<string, number>();
  const headStagedMap =
    hasCommittedHead && hasRange(currentHead, { cached: true })
      ? getNumstatByPath(repoDir, currentHead, { cached: true, errors })
      : new Map<string, number>();
  const headWorkingMap =
    hasCommittedHead && hasRange(currentHead)
      ? getNumstatByPath(repoDir, currentHead, { errors })
      : new Map<string, number>();

  let needIndexToWorking = false;
  for (const p of netStagedMap.keys()) {
    if (netWorkingMap.has(p)) {
      needIndexToWorking = true;
      break;
    }
  }
  if (!needIndexToWorking && hasCommittedHead) {
    for (const p of headStagedMap.keys()) {
      if (headWorkingMap.has(p)) {
        needIndexToWorking = true;
        break;
      }
    }
  }
  const indexToWorkingMap = needIndexToWorking
    ? getNumstatByPath(repoDir, undefined, { errors })
    : new Map<string, number>();

  const allPaths = new Set<string>([
    ...netWorkingMap.keys(),
    ...netStagedMap.keys(),
    ...committedMap.keys(),
    ...headStagedMap.keys(),
    ...headWorkingMap.keys(),
    ...indexToWorkingMap.keys(),
  ]);

  let trackedTotal = 0;
  for (const p of allPaths) {
    const perPathBase = Math.max(
      netWorkingMap.get(p) ?? 0,
      netStagedMap.get(p) ?? 0,
      indexToWorkingMap.get(p) ?? 0
    );
    const perPathHead = hasCommittedHead
      ? (committedMap.get(p) ?? 0) +
        Math.max(
          headStagedMap.get(p) ?? 0,
          headWorkingMap.get(p) ?? 0,
          indexToWorkingMap.get(p) ?? 0
        )
      : 0;
    trackedTotal += Math.max(perPathBase, perPathHead);
  }
  let total = trackedTotal;

  for (const rel of untrackedFiles) {
    const absPath = path.join(repoDir, rel);
    if (!fs.existsSync(absPath)) {
      continue;
    }
    try {
      const stat = fs.lstatSync(absPath);
      if (!stat.isFile() || stat.size > 512 * 1024) {
        continue;
      }
      const content = fs.readFileSync(absPath, "utf8");
      if (content.includes("\0")) {
        continue;
      }
      if (content.length > 0) {
        total += content.split(/\r?\n/).length;
      }
    } catch {
      // Skip unreadable untracked files cleanly.
    }
  }

  return total;
}

function resolveGitCommonDirReal(dir: string): string | null {
  const raw = runGit(dir, ["rev-parse", "--git-common-dir"])?.replace(
    /[\r\n]+$/,
    ""
  );
  if (!raw) {
    return null;
  }
  const abs = path.isAbsolute(raw) ? raw : path.resolve(dir, raw);
  return fs.existsSync(abs) ? fs.realpathSync(abs) : null;
}

function verifyReportedExecutionWorktree(input: {
  record: TaskRecord;
  repoDir?: string;
  policyOptions?: PolicyResolutionOptions;
}): {
  repoDir: string;
  unavailableReason: string | null;
  resolvedBaselineGitHead?: string | null;
} {
  const rawTargetDir = path.resolve(
    input.repoDir ?? input.record.worktreePath ?? input.record.cwd
  );

  if (input.record.worktree === true && !input.record.worktreePath) {
    return {
      repoDir: rawTargetDir,
      unavailableReason:
        "worktree_unavailable: worktree execution completed without reporting a resolved worktreePath",
    };
  }

  if (input.record.worktree === true) {
    let dirExists = false;
    try {
      dirExists = fs.statSync(rawTargetDir).isDirectory();
    } catch {
      dirExists = false;
    }
    if (!dirExists) {
      return {
        repoDir: rawTargetDir,
        unavailableReason: `worktree_unavailable: execution directory "${rawTargetDir}" no longer exists; changes could not be inspected`,
      };
    }

    const callerBaselineRoot =
      input.policyOptions?.baselineCallerRepoRoot !== undefined
        ? input.policyOptions.baselineCallerRepoRoot
        : input.policyOptions?.baselineCallerInGitRepo === false
          ? undefined
          : input.policyOptions?.baselineRepoRoot;
    const callerLookupDir = fs.existsSync(input.record.cwd)
      ? input.record.cwd
      : callerBaselineRoot && fs.existsSync(callerBaselineRoot)
        ? callerBaselineRoot
        : input.record.cwd;
    const callerIsGit =
      input.policyOptions?.baselineCallerInGitRepo !== undefined
        ? input.policyOptions.baselineCallerInGitRepo === true ||
          (fs.existsSync(callerLookupDir) && isGitRepository(callerLookupDir))
        : input.policyOptions?.baselineInGitRepo === true ||
          (fs.existsSync(callerLookupDir) && isGitRepository(callerLookupDir));
    const topRaw =
      runGit(rawTargetDir, ["rev-parse", "--show-toplevel"])?.replace(
        /[\r\n]+$/,
        ""
      ) ?? null;
    if (!topRaw) {
      return {
        repoDir: rawTargetDir,
        unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" is not a valid Git worktree`,
      };
    }

    const realWorktreeTop = fs.realpathSync(topRaw);
    const realRawTarget = fs.realpathSync(rawTargetDir);
    const callerTopRaw = fs.existsSync(callerLookupDir)
      ? runGit(callerLookupDir, ["rev-parse", "--show-toplevel"])?.replace(
          /[\r\n]+$/,
          ""
        ) ?? null
      : null;
    const realCallerTop =
      callerTopRaw && fs.existsSync(callerTopRaw)
        ? fs.realpathSync(callerTopRaw)
        : null;

    if (callerIsGit && realCallerTop === null) {
      return {
        repoDir: rawTargetDir,
        unavailableReason: `worktree_unavailable: caller checkout "${input.record.cwd}" is not a valid Git worktree`,
      };
    }

    if (realCallerTop !== null && realWorktreeTop === realCallerTop) {
      return {
        repoDir: rawTargetDir,
        unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" resolved to caller checkout "${realCallerTop}" instead of an isolated Git worktree`,
      };
    }

    if (realCallerTop !== null) {
      const worktreeCommonDir = resolveGitCommonDirReal(rawTargetDir);
      const callerCommonDir = resolveGitCommonDirReal(callerLookupDir);
      const sameCommonDir =
        worktreeCommonDir !== null &&
        callerCommonDir !== null &&
        worktreeCommonDir === callerCommonDir;
      if (!sameCommonDir) {
        return {
          repoDir: rawTargetDir,
          unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" does not belong to the caller repository's Git common directory`,
        };
      }
    }

    if (realRawTarget !== realWorktreeTop) {
      const samePrefix =
        realCallerTop !== null &&
        runGit(rawTargetDir, ["rev-parse", "--show-prefix"]) ===
          runGit(callerLookupDir, ["rev-parse", "--show-prefix"]);
      if (!samePrefix) {
        return {
          repoDir: rawTargetDir,
          unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" is not a valid isolated worktree root`,
        };
      }
    }

    const sessionWt = input.policyOptions?.sessionWorktreePath;
    let resolvedBaselineGitHead: string | null | undefined;
    if (sessionWt !== undefined) {
      if (sessionWt === null) {
        return {
          repoDir: rawTargetDir,
          unavailableReason:
            "worktree_unavailable: execution worktree could not be verified from session metadata",
        };
      }
      const realSessionWt = fs.existsSync(sessionWt)
        ? fs.realpathSync(sessionWt)
        : path.resolve(sessionWt);
      const realSessionWtTop = resolveComparableWorktreeRoot(sessionWt);
      if (
        realSessionWt !== realRawTarget &&
        realSessionWt !== realWorktreeTop &&
        realSessionWtTop !== realWorktreeTop
      ) {
        return {
          repoDir: rawTargetDir,
          unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" does not match session metadata "${sessionWt}"`,
        };
      }
      if (input.record.kind === "run" && callerIsGit) {
        const baselineWts = input.policyOptions?.baselineWorktreePaths;
        if (!baselineWts) {
          return {
            repoDir: rawTargetDir,
            unavailableReason: `worktree_unavailable: launch worktree inventory is missing; baseline commit for "${rawTargetDir}" could not be verified`,
          };
        }
        if (baselineWts.includes(realWorktreeTop)) {
          const wtHeads = input.policyOptions?.baselineWorktreeHeads;
          if (
            !wtHeads ||
            !Object.prototype.hasOwnProperty.call(wtHeads, realWorktreeTop)
          ) {
            return {
              repoDir: rawTargetDir,
              unavailableReason: `worktree_unavailable: launch baseline commit for pre-existing worktree "${rawTargetDir}" could not be verified`,
            };
          }
          resolvedBaselineGitHead = wtHeads[realWorktreeTop];
        }
      }
    } else if (!callerIsGit || realCallerTop === null) {
      return {
        repoDir: rawTargetDir,
        unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" cannot be verified without a caller Git repository or matching session metadata`,
      };
    } else {
      const baselineWts = input.policyOptions?.baselineWorktreePaths;
      if (input.record.kind === "run" && baselineWts?.includes(realWorktreeTop)) {
        return {
          repoDir: rawTargetDir,
          unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" already existed before this task started`,
        };
      }
      const currentWts = listGitWorktreePaths(callerLookupDir);
      if (input.record.kind === "run") {
        if (!currentWts) {
          return {
            repoDir: rawTargetDir,
            unavailableReason: `worktree_unavailable: failed enumerating Git worktrees for "${rawTargetDir}"`,
          };
        }
        if (!baselineWts) {
          return {
            repoDir: rawTargetDir,
            unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" cannot be verified without session metadata or a launch worktree inventory`,
          };
        } else {
          const baselineSet = new Set(baselineWts);
          const newWts = currentWts.filter((w) => !baselineSet.has(w));
          if (newWts.length !== 1 || newWts[0] !== realWorktreeTop) {
            return {
              repoDir: rawTargetDir,
              unavailableReason: `worktree_unavailable: reported worktree "${rawTargetDir}" cannot be uniquely bound among newly created worktrees without session metadata`,
            };
          }
        }
      } else if (input.record.kind === "resume") {
        const linked = currentWts
          ? currentWts.filter((w) => w !== realCallerTop)
          : [];
        if (linked.length !== 1 || linked[0] !== realWorktreeTop) {
          return {
            repoDir: rawTargetDir,
            unavailableReason: `worktree_unavailable: resumed worktree "${rawTargetDir}" cannot be bound to this session`,
          };
        }
      }
    }

    return {
      repoDir: path.resolve(topRaw),
      unavailableReason: null,
      ...(resolvedBaselineGitHead !== undefined
        ? { resolvedBaselineGitHead }
        : {}),
    };
  }

  const resolvedTarget = resolveGitWorktreeRoot(rawTargetDir);
  const baselineRoot = input.policyOptions?.baselineRepoRoot;
  const anchorToBaseline =
    input.policyOptions?.baselineInGitRepo === true &&
    baselineRoot &&
    fs.existsSync(baselineRoot) &&
    isGitRepository(baselineRoot);
  const repoDir = anchorToBaseline
    ? baselineRoot!
    : !fs.existsSync(resolvedTarget) &&
        baselineRoot &&
        fs.existsSync(baselineRoot) &&
        isGitRepository(baselineRoot)
      ? baselineRoot
      : resolvedTarget;
  const expectedWorktree =
    input.policyOptions?.baselineInGitRepo === true ||
    typeof input.policyOptions?.baselineGitHead === "string" ||
    input.policyOptions?.baselineRepoPolicy !== undefined;
  if (expectedWorktree && !fs.existsSync(repoDir)) {
    return {
      repoDir,
      unavailableReason: `worktree_unavailable: execution directory "${repoDir}" no longer exists; changes could not be inspected`,
    };
  }

  return { repoDir, unavailableReason: null };
}

/** Deterministically evaluates review_gate and monotonic ratchet against resolved external/repo policies (failing closed on load errors). */
export function evaluateReviewGate(input: {
  record: TaskRecord;
  repoDir?: string;
  policyOptions?: PolicyResolutionOptions;
}): { reviewGate: ReviewGateDecision; gateWeakening: GateWeakeningReport } {
  const { repoDir, unavailableReason, resolvedBaselineGitHead } =
    verifyReportedExecutionWorktree(input);

  if (unavailableReason !== null) {
    const launchErrors = (input.policyOptions?.baselineLoadErrors ?? []).map(
      (e) => `baseline_policy_load_error: ${e}`
    );
    const hasLaunchErrors = launchErrors.length > 0;
    const reasons = [unavailableReason, ...launchErrors];
    return {
      reviewGate: {
        required: true,
        human_approval_required: hasLaunchErrors,
        policy_source: "error:worktree_unavailable",
        reasons,
        recommended_action: hasLaunchErrors
          ? "Escalate to human approval: baseline gate policy failed to load at task launch and the execution worktree was unavailable."
          : "Run an independent read-only marshai_review or inspect execution logs manually before finalizing, because the execution worktree was unavailable.",
      },
      gateWeakening: {
        detected: hasLaunchErrors,
        human_approval_required: hasLaunchErrors,
        violations: reasons,
      },
    };
  }

  const effectivePolicyOptions: PolicyResolutionOptions | undefined =
    resolvedBaselineGitHead !== undefined
      ? {
          ...input.policyOptions,
          baselineGitHead: resolvedBaselineGitHead,
        }
      : input.policyOptions;

  let resolvedPolicy: EffectiveGatePolicy;
  let policySource: string;

  try {
    const resolved = resolveEffectiveGatePolicyAtRoot(
      repoDir,
      effectivePolicyOptions
    );
    resolvedPolicy = resolved.policy;
    policySource = resolved.policySource;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const reason = `policy_load_error: ${msg}`;
    let ratchetReport: GateWeakeningReport = {
      detected: false,
      human_approval_required: true,
      violations: [reason],
    };
    const reasons = [reason];
    try {
      const evaluated = evaluateMonotonicRatchetAtRoot(
        repoDir,
        effectivePolicyOptions
      );
      if (evaluated.detected) {
        ratchetReport = {
          detected: true,
          human_approval_required: true,
          violations: [...new Set([reason, ...evaluated.violations])],
        };
        for (const violation of evaluated.violations) {
          reasons.push(`gate_weakening: ${violation}`);
        }
      }
    } catch {
      // Preserve load-error fail-closed decision when ratchet also fails.
    }
    return {
      reviewGate: {
        required: true,
        human_approval_required: true,
        policy_source: "error:policy_load_failed",
        reasons,
        recommended_action: ratchetReport.detected
          ? "STOP: Gate policy failed to load and gate_weakening was detected. Escalate to human for explicit approval."
          : "STOP: Gate policy failed to load. Fix the gate policy configuration or escalate to human for explicit approval.",
      },
      gateWeakening: ratchetReport,
    };
  }

  const gateWeakening = evaluateMonotonicRatchetAtRoot(
    repoDir,
    effectivePolicyOptions
  );

  if (!resolvedPolicy.enabled) {
    const reasons: string[] = [];
    if (gateWeakening.detected) {
      for (const violation of gateWeakening.violations) {
        reasons.push(`gate_weakening: ${violation}`);
      }
    }
    return {
      reviewGate: {
        required: gateWeakening.detected,
        human_approval_required: gateWeakening.human_approval_required,
        disabled: true,
        policy_source: policySource,
        reasons,
        ...(gateWeakening.human_approval_required
          ? {
              recommended_action:
                "STOP: gate_weakening detected. Escalate to human for explicit approval; do not bundle gate relaxations inside feature changes.",
            }
          : {}),
      },
      gateWeakening,
    };
  }

  const reasons: string[] = [];

  if (resolvedPolicy.alwaysRequireReview) {
    reasons.push(
      `always_require_review: policy (${policySource}) mandates review on every change`
    );
  }

  const inGitRepo = isGitRepository(repoDir);
  let diffBaseRef: string | null = null;
  let currentHead: string | null = null;
  let resolvedBaseCommit: string | undefined;
  if (inGitRepo) {
    const { baseRef } = resolveGitBaseRef(
      repoDir,
      effectivePolicyOptions?.baselineGitHead,
      effectivePolicyOptions?.baselineInGitRepo
    );
    if (baseRef !== null) {
      resolvedBaseCommit =
        runGit(repoDir, ["rev-parse", "--verify", `${baseRef}^{commit}`])?.replace(
          /[\r\n]+$/,
          ""
        ) ?? undefined;
    }
    diffBaseRef = baseRef ?? getEmptyTreeHash(repoDir);
    currentHead =
      runGit(repoDir, ["rev-parse", "--verify", "HEAD"])?.replace(
        /[\r\n]+$/,
        ""
      ) ?? null;
  }

  const diffRanges: GateDiffRange[] = [];
  if (inGitRepo && diffBaseRef !== null) {
    diffRanges.push({ from: diffBaseRef });
    diffRanges.push({ from: diffBaseRef, cached: true });
    if (currentHead !== null && currentHead !== diffBaseRef) {
      diffRanges.push({ from: diffBaseRef, to: currentHead });
      diffRanges.push({ from: currentHead });
      diffRanges.push({ from: currentHead, cached: true });
    }
  }

  const gitEnumErrors: string[] = [];
  const trackedChangedSet = new Set<string>();
  const addedTrackedSet = new Set<string>();
  const deletedOrRenamedSet = new Set<string>();
  const nonEmptyDiffRanges: GateDiffRange[] = [];
  const nonEmptyRangeKeys = new Set<string>();

  for (const range of diffRanges) {
    const args = range.cached
      ? ["diff", "--name-status", "-z", "--cached", range.from]
      : range.to !== undefined
        ? ["diff", "--name-status", "-z", range.from, range.to]
        : ["diff", "--name-status", "-z", range.from];
    const res = runGitStrict(repoDir, args);
    if (!res.ok) {
      gitEnumErrors.push(`${args.join(" ")}: ${res.error}`);
      nonEmptyDiffRanges.push(range);
      nonEmptyRangeKeys.add(gateDiffRangeKey(range));
      continue;
    }
    const entries = parseNameStatusZ(res.stdout);
    if (entries.length === 0) {
      continue;
    }
    nonEmptyDiffRanges.push(range);
    nonEmptyRangeKeys.add(gateDiffRangeKey(range));
    for (const entry of entries) {
      const primaryPath = entry.newPath ?? entry.oldPath;
      trackedChangedSet.add(primaryPath);
      if (entry.status.startsWith("A")) {
        addedTrackedSet.add(entry.oldPath);
      } else if (entry.status.startsWith("C")) {
        addedTrackedSet.add(entry.newPath ?? entry.oldPath);
      }
      if (entry.status.startsWith("D") || entry.status.startsWith("R")) {
        deletedOrRenamedSet.add(primaryPath);
      }
    }
  }

  const trackedChanged = [...trackedChangedSet];
  const addedTracked = [...addedTrackedSet];
  let untrackedFiles: string[] = [];
  if (inGitRepo) {
    const untrackedRes = runGitStrict(repoDir, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ]);
    if (!untrackedRes.ok) {
      gitEnumErrors.push(`ls-files: ${untrackedRes.error}`);
    } else {
      untrackedFiles = splitNulPaths(untrackedRes.stdout);
    }
  }
  const deletedOrRenamed = [...deletedOrRenamedSet];

  if (gitEnumErrors.length > 0) {
    reasons.push(`git_diff_error: ${gitEnumErrors[0]}`);
  }

  const allChangedFiles = [
    ...new Set([
      ...trackedChanged,
      ...untrackedFiles,
      ...(input.record.result?.changed_files ?? []).map(normalizeMatchPath),
    ]),
  ].filter(Boolean);

  const protectedHits = allChangedFiles.filter((file) =>
    isProtectedPath(file, resolvedPolicy.protectedPaths)
  );
  if (protectedHits.length > 0) {
    reasons.push(`protected_paths: ${protectedHits.join(", ")}`);
  }

  const newFiles = [...new Set([...addedTracked, ...untrackedFiles])].filter(
    Boolean
  );
  if (newFiles.length > 0) {
    reasons.push(`new_files: ${newFiles.join(", ")}`);
  }

  // Scan added diff lines for anti-bypass patterns across committed and working-tree ranges.
  const gitDiffErrors: string[] = [];
  if (inGitRepo && diffBaseRef !== null) {
    const compiledPatterns: Array<{ raw: string; regex: RegExp }> = [];
    for (const raw of resolvedPolicy.antiBypassPatterns) {
      try {
        compiledPatterns.push({ raw, regex: new RegExp(raw, "i") });
      } catch {
        // Ignore invalid user pattern without failing valid rules.
      }
    }

    const patternHits = scanAddedDiffLinesForPatterns(
      repoDir,
      nonEmptyDiffRanges,
      untrackedFiles,
      compiledPatterns,
      5,
      gitDiffErrors
    );
    if (patternHits.length > 0) {
      reasons.push(`anti_bypass_pattern: ${patternHits.slice(0, 5).join("; ")}`);
    }
  }

  // Blast radius check.
  const { maxFiles, maxChangedLines } = resolvedPolicy.blastRadius;
  const changedLinesCount =
    inGitRepo && diffBaseRef !== null
      ? countGitChangedLines(
          repoDir,
          diffBaseRef,
          currentHead,
          untrackedFiles,
          nonEmptyRangeKeys,
          gitDiffErrors
        )
      : 0;

  if (gitDiffErrors.length > 0 && gitEnumErrors.length === 0) {
    reasons.push(`git_diff_error: ${gitDiffErrors[0]}`);
  }

  if (allChangedFiles.length > maxFiles) {
    reasons.push(
      `blast_radius: ${allChangedFiles.length} changed files exceeds threshold (${maxFiles})`
    );
  }
  if (changedLinesCount > maxChangedLines) {
    reasons.push(
      `blast_radius: ${changedLinesCount} changed lines exceeds threshold (${maxChangedLines})`
    );
  }
  if (deletedOrRenamed.length > 0) {
    reasons.push(
      `blast_radius: deleted or renamed files (${deletedOrRenamed.join(", ")})`
    );
  }

  // Execution signals.
  if (input.record.kind === "resume") {
    reasons.push("execution_signal: task ran via marshai_resume rework loop");
  }
  if (
    input.record.status === "timed_out" ||
    input.record.status === "failed"
  ) {
    reasons.push(`execution_signal: task status=${input.record.status}`);
  }
  if (input.record.result && input.record.result.status !== "completed") {
    reasons.push(
      `execution_signal: result.status=${input.record.result.status}`
    );
  }
  if (input.record.result && input.record.result.blockers.length > 0) {
    reasons.push(
      `execution_signal: ${input.record.result.blockers.length} unresolved blocker(s)`
    );
  }

  // Monotonic ratchet violations.
  if (gateWeakening.detected) {
    for (const violation of gateWeakening.violations) {
      reasons.push(`gate_weakening: ${violation}`);
    }
  }

  const workingRangeRef = currentHead ?? diffBaseRef;
  const hasUncommittedChanges =
    inGitRepo &&
    (untrackedFiles.length > 0 ||
      (workingRangeRef !== null &&
        (nonEmptyRangeKeys.has(gateDiffRangeKey({ from: workingRangeRef })) ||
          nonEmptyRangeKeys.has(
            gateDiffRangeKey({ from: workingRangeRef, cached: true })
          ))));

  const required = reasons.length > 0;
  const humanApprovalRequired = gateWeakening.human_approval_required;

  let recommendedAction: string | undefined;
  if (humanApprovalRequired) {
    recommendedAction =
      "STOP: gate_weakening detected. Escalate to human for explicit approval; do not bundle gate relaxations inside feature changes.";
  } else if (required) {
    if (resolvedBaseCommit && currentHead && resolvedBaseCommit !== currentHead) {
      const baseIsAncestor = runGitStrict(repoDir, [
        "merge-base",
        "--is-ancestor",
        resolvedBaseCommit,
        currentHead,
      ]).ok;
      if (baseIsAncestor) {
        recommendedAction = hasUncommittedChanges
          ? `Run an independent read-only marshai_review with base: "${resolvedBaseCommit}" (covering ${resolvedBaseCommit}..${currentHead}) and inspect remaining uncommitted changes before finalizing.`
          : `Run an independent read-only marshai_review with base: "${resolvedBaseCommit}" (covering ${resolvedBaseCommit}..${currentHead}) before finalizing.`;
      } else {
        recommendedAction = hasUncommittedChanges
          ? `HEAD moved backward or diverged from launch commit ${resolvedBaseCommit} to ${currentHead}. Run an independent read-only review inspecting explicit two-endpoint diff (git diff ${resolvedBaseCommit} ${currentHead}) and remaining uncommitted changes before finalizing.`
          : `HEAD moved backward or diverged from launch commit ${resolvedBaseCommit} to ${currentHead}. Run an independent read-only review inspecting explicit two-endpoint diff (git diff ${resolvedBaseCommit} ${currentHead}) before finalizing.`;
      }
    } else if (!resolvedBaseCommit && currentHead) {
      const emptyTree = getEmptyTreeHash(repoDir);
      recommendedAction = hasUncommittedChanges
        ? `Repository initialized commits without a prior HEAD through ${currentHead}. Run an independent read-only review inspecting full initial history (git diff ${emptyTree} ${currentHead}) and remaining uncommitted changes before finalizing.`
        : `Repository initialized commits without a prior HEAD through ${currentHead}. Run an independent read-only review inspecting full initial history (git diff ${emptyTree} ${currentHead}) before finalizing.`;
    } else {
      recommendedAction =
        "Run an independent read-only marshai_review (preferring a cross-model/profile executor) before finalizing.";
    }
  }

  return {
    reviewGate: {
      required,
      human_approval_required: humanApprovalRequired,
      policy_source: policySource,
      ...(resolvedBaseCommit ? { base_commit: resolvedBaseCommit } : {}),
      ...(currentHead ? { head_commit: currentHead } : {}),
      ...(inGitRepo ? { has_uncommitted_changes: hasUncommittedChanges } : {}),
      reasons,
      ...(recommendedAction ? { recommended_action: recommendedAction } : {}),
    },
    gateWeakening,
  };
}

/** Extracts passive gate-improvement proposals (`GATE_PROPOSAL: ...`) from structured review output. */
export function extractGateProposals(result?: StructuredTaskResult): string[] {
  if (!result?.next_steps?.length) {
    return [];
  }
  const proposals: string[] = [];
  for (const step of result.next_steps) {
    const match = step.trim().match(/^GATE_PROPOSAL\s*:\s*(.+)$/i);
    if (match?.[1]) {
      proposals.push(match[1].trim());
    }
  }
  return proposals;
}
