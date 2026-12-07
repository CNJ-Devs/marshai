import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isTestOrGateFile } from "./audit.js";
import type {
  GateWeakeningReport,
  ReviewGateDecision,
  StructuredTaskResult,
  TaskRecord,
} from "./types.js";

export const GATE_CONFIG_FILENAME = ".marshai-gate.json";

export const DEFAULT_BLAST_RADIUS = {
  maxFiles: 5,
  maxChangedLines: 120,
} as const;

export const DEFAULT_PROTECTED_PATTERNS: readonly string[] = [
  "tests/**",
  "test/**",
  "__tests__/**",
  "e2e/**",
  "spec/**",
  "specs/**",
  "*.test.*",
  "*.spec.*",
  "scripts/verify*",
  "scripts/check-*",
  "scripts/smoke-test*",
  "scripts/gate*",
  ".github/workflows/**",
  "schemas/**",
  "skills/*/SKILL.md",
  ".marshai-gate.json",
  "AGENTS.md",
  "CLAUDE.md",
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "Dockerfile*",
  "docker-compose*.yml",
  "docker-compose*.yaml",
  "Caddyfile*",
  "*.tf",
  "*.tfvars",
  "helm/**",
  "k8s/**",
  "infra/**",
];

export const DEFAULT_ANTI_BYPASS_PATTERNS: readonly string[] = [
  "use_output_schema\\s*[:=]\\s*false",
  "useOutputSchema\\s*[:=]\\s*false",
  "--no-verify",
  "danger-full-access",
  "\\b(?:it|test|describe)\\.skip\\s*\\(",
  "\\b(?:xit|xtest|xdescribe)\\s*\\(",
  "@ts-ignore\\b|@ts-nocheck\\b",
  "eslint-disable(?:-next-line)?\\b",
];

export const RepoGateConfigSchema = z.object({
  version: z.literal(1),
  alwaysRequireReview: z.boolean().optional(),
  protectedPaths: z.array(z.string().min(1)).optional(),
  antiBypassPatterns: z.array(z.string().min(1)).optional(),
  blastRadius: z
    .object({
      maxFiles: z.number().int().min(1).optional(),
      maxChangedLines: z.number().int().min(1).optional(),
    })
    .optional(),
});

export type RepoGateConfig = z.infer<typeof RepoGateConfigSchema>;

const TEST_FILE_PATTERN =
  /(?:(^|\/)(tests?|__tests__|e2e|spec|specs)\/.*|\.(test|spec)\.[cm]?[jt]sx?$)/i;
const CRITICAL_GATE_FILE_PATTERN =
  /^(?:\.github\/workflows\/.+|scripts\/(?:verify|check-|smoke-test|gate).*)$/i;
const ASSERTION_PATTERN = /\b(?:expect|assert(?:\.[a-zA-Z]+)?)\s*\(/g;
const SKIPPED_TEST_PATTERN =
  /\b(?:(?:it|test|describe)\.(?:skip|todo)|(?:xit|xtest|xdescribe))\s*\(/g;

function normalizeRelPath(filePath: string): string {
  return filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeRelPath(pattern);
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

function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(normalizeRelPath(filePath));
}

function isCriticalGateFile(filePath: string): boolean {
  return CRITICAL_GATE_FILE_PATTERN.test(normalizeRelPath(filePath));
}

function countMatches(text: string, regex: RegExp): number {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, flags);
  return [...text.matchAll(cloned)].length;
}

function runGit(repoDir: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function hasGitHead(repoDir: string): boolean {
  return runGit(repoDir, ["rev-parse", "--verify", "HEAD"]) !== null;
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

/** Loads and validates an optional `<repoDir>/.marshai-gate.json` file. */
export function loadRepoGateConfig(repoDir: string): RepoGateConfig | null {
  const configPath = path.join(repoDir, GATE_CONFIG_FILENAME);
  if (!fs.existsSync(configPath)) {
    return null;
  }
  const raw = fs.readFileSync(configPath, "utf8");
  return RepoGateConfigSchema.parse(JSON.parse(raw));
}

/** Returns true when a file path matches MarshAI's built-in or repository-configured protected boundaries. */
export function isProtectedPath(
  filePath: string,
  extraPatterns: readonly string[] = []
): boolean {
  const normalized = normalizeRelPath(filePath);
  if (!normalized) {
    return false;
  }
  if (isTestOrGateFile(normalized)) {
    return true;
  }
  for (const pattern of DEFAULT_PROTECTED_PATTERNS) {
    if (globToRegExp(pattern).test(normalized)) {
      return true;
    }
  }
  for (const pattern of extraPatterns) {
    if (globToRegExp(pattern).test(normalized)) {
      return true;
    }
  }
  return false;
}

/** Monotonic ratchet detector: flags deletions or relaxations of gates, thresholds, or test assertions vs HEAD. */
export function evaluateMonotonicRatchet(repoDir: string): GateWeakeningReport {
  if (!fs.existsSync(repoDir) || !hasGitHead(repoDir)) {
    return {
      detected: false,
      human_approval_required: false,
      violations: [],
    };
  }

  const violations: string[] = [];

  // 1. Compare `.marshai-gate.json` against HEAD.
  const headGateRaw = runGit(repoDir, ["show", `HEAD:${GATE_CONFIG_FILENAME}`]);
  if (headGateRaw !== null) {
    let headCfg: RepoGateConfig | null = null;
    try {
      headCfg = RepoGateConfigSchema.parse(JSON.parse(headGateRaw));
    } catch {
      headCfg = null;
    }

    if (headCfg) {
      const currPath = path.join(repoDir, GATE_CONFIG_FILENAME);
      if (!fs.existsSync(currPath)) {
        violations.push(`Deleted ${GATE_CONFIG_FILENAME} that existed in HEAD.`);
      } else {
        let currCfg: RepoGateConfig | null = null;
        try {
          currCfg = loadRepoGateConfig(repoDir);
        } catch (err) {
          violations.push(
            `Corrupted ${GATE_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`
          );
        }

        if (currCfg) {
          if (
            headCfg.alwaysRequireReview === true &&
            currCfg.alwaysRequireReview !== true
          ) {
            violations.push(
              `${GATE_CONFIG_FILENAME}: lowered alwaysRequireReview from true to ${String(currCfg.alwaysRequireReview ?? false)}.`
            );
          }

          const currProtected = new Set(currCfg.protectedPaths ?? []);
          for (const entry of headCfg.protectedPaths ?? []) {
            if (!currProtected.has(entry)) {
              violations.push(
                `${GATE_CONFIG_FILENAME}: removed protectedPaths entry "${entry}".`
              );
            }
          }

          const currPatterns = new Set(currCfg.antiBypassPatterns ?? []);
          for (const pattern of headCfg.antiBypassPatterns ?? []) {
            if (!currPatterns.has(pattern)) {
              violations.push(
                `${GATE_CONFIG_FILENAME}: removed antiBypassPatterns entry "${pattern}".`
              );
            }
          }

          if (headCfg.blastRadius?.maxFiles !== undefined) {
            const nextMaxFiles = currCfg.blastRadius?.maxFiles;
            if (
              nextMaxFiles === undefined ||
              nextMaxFiles > headCfg.blastRadius.maxFiles
            ) {
              violations.push(
                `${GATE_CONFIG_FILENAME}: relaxed blastRadius.maxFiles (was ${headCfg.blastRadius.maxFiles}, now ${nextMaxFiles ?? "unset"}).`
              );
            }
          }

          if (headCfg.blastRadius?.maxChangedLines !== undefined) {
            const nextMaxLines = currCfg.blastRadius?.maxChangedLines;
            if (
              nextMaxLines === undefined ||
              nextMaxLines > headCfg.blastRadius.maxChangedLines
            ) {
              violations.push(
                `${GATE_CONFIG_FILENAME}: relaxed blastRadius.maxChangedLines (was ${headCfg.blastRadius.maxChangedLines}, now ${nextMaxLines ?? "unset"}).`
              );
            }
          }
        }
      }
    }
  }

  // 2. Deleted test files or critical CI/gate scripts.
  const deletedFiles = splitNonEmptyLines(
    runGit(repoDir, ["diff", "--name-only", "--diff-filter=D", "HEAD"])
  );
  for (const rel of deletedFiles) {
    if (isTestFilePath(rel)) {
      violations.push(`Deleted test file: ${rel}`);
    } else if (isCriticalGateFile(rel)) {
      violations.push(`Deleted CI/gate script: ${rel}`);
    }
  }

  // 3. Modified test files: assertion count cannot shrink and skipped tests cannot grow.
  const modifiedFiles = splitNonEmptyLines(
    runGit(repoDir, ["diff", "--name-only", "--diff-filter=M", "HEAD"])
  );
  for (const rel of modifiedFiles) {
    if (!isTestFilePath(rel)) {
      continue;
    }
    const oldContent = runGit(repoDir, ["show", `HEAD:${rel}`]);
    const absPath = path.join(repoDir, rel);
    if (oldContent === null || !fs.existsSync(absPath)) {
      continue;
    }
    const newContent = fs.readFileSync(absPath, "utf8");

    const oldAssertions = countMatches(oldContent, ASSERTION_PATTERN);
    const newAssertions = countMatches(newContent, ASSERTION_PATTERN);
    if (newAssertions < oldAssertions) {
      violations.push(
        `Reduced assertion count in ${rel} (${oldAssertions} -> ${newAssertions}).`
      );
    }

    const oldSkipped = countMatches(oldContent, SKIPPED_TEST_PATTERN);
    const newSkipped = countMatches(newContent, SKIPPED_TEST_PATTERN);
    if (newSkipped > oldSkipped) {
      violations.push(
        `Added skipped/todo test(s) in ${rel} (${oldSkipped} -> ${newSkipped}).`
      );
    }
  }

  return {
    detected: violations.length > 0,
    human_approval_required: violations.length > 0,
    violations,
  };
}

function collectAddedDiffLines(
  repoDir: string,
  untrackedFiles: readonly string[]
): Array<{ source: string; line: string }> {
  const entries: Array<{ source: string; line: string }> = [];
  const rawDiff = runGit(repoDir, ["diff", "-U0", "HEAD"]) ?? "";
  let currentFile = "git-diff";

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length);
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@ ")) {
      continue;
    }
    if (line.startsWith("+")) {
      entries.push({ source: currentFile, line: line.slice(1) });
    }
  }

  for (const rel of untrackedFiles) {
    const absPath = path.join(repoDir, rel);
    if (!fs.existsSync(absPath)) {
      continue;
    }
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > 256 * 1024) {
        continue;
      }
      const content = fs.readFileSync(absPath, "utf8");
      if (content.includes("\0")) {
        continue;
      }
      for (const line of content.split(/\r?\n/)) {
        entries.push({ source: rel, line });
      }
    } catch {
      // Skip unreadable untracked paths cleanly.
    }
  }

  return entries;
}

function countGitChangedLines(
  repoDir: string,
  untrackedFiles: readonly string[]
): number {
  let total = 0;
  const numstat = runGit(repoDir, ["diff", "--numstat", "HEAD"]);
  for (const line of splitNonEmptyLines(numstat)) {
    const parts = line.split("\t");
    const added = Number.parseInt(parts[0] ?? "0", 10);
    const deleted = Number.parseInt(parts[1] ?? "0", 10);
    if (!Number.isNaN(added)) {
      total += added;
    }
    if (!Number.isNaN(deleted)) {
      total += deleted;
    }
  }

  for (const rel of untrackedFiles) {
    const absPath = path.join(repoDir, rel);
    if (!fs.existsSync(absPath)) {
      continue;
    }
    try {
      const stat = fs.statSync(absPath);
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

function compilePattern(patternText: string): RegExp {
  return new RegExp(patternText, "i");
}

/** Deterministically computes whether independent marshai_review is required and detects any gate weakening. */
export function evaluateReviewGate(input: {
  record: TaskRecord;
  repoDir?: string;
}): { reviewGate: ReviewGateDecision; gateWeakening: GateWeakeningReport } {
  const repoDir = path.resolve(
    input.repoDir ?? input.record.worktreePath ?? input.record.cwd
  );

  let gateCfg: RepoGateConfig | null = null;
  let gateConfigError: string | undefined;
  try {
    if (fs.existsSync(repoDir)) {
      gateCfg = loadRepoGateConfig(repoDir);
    }
  } catch (err) {
    gateConfigError = err instanceof Error ? err.message : String(err);
  }

  const reasons: string[] = [];
  if (gateConfigError) {
    reasons.push(`gate_config_invalid: ${gateConfigError}`);
  }

  if (gateCfg?.alwaysRequireReview) {
    reasons.push(
      `always_require_review: ${GATE_CONFIG_FILENAME} mandates review on every change`
    );
  }

  const inGitRepo = fs.existsSync(repoDir) && hasGitHead(repoDir);
  const trackedChanged = inGitRepo
    ? splitNonEmptyLines(runGit(repoDir, ["diff", "--name-only", "HEAD"]))
    : [];
  const addedTracked = inGitRepo
    ? splitNonEmptyLines(
        runGit(repoDir, ["diff", "--name-only", "--diff-filter=A", "HEAD"])
      )
    : [];
  const untrackedFiles = inGitRepo
    ? splitNonEmptyLines(
        runGit(repoDir, ["ls-files", "--others", "--exclude-standard"])
      )
    : [];
  const deletedOrRenamed = inGitRepo
    ? splitNonEmptyLines(
        runGit(repoDir, ["diff", "--name-only", "--diff-filter=DR", "HEAD"])
      )
    : [];

  const allChangedFiles = [
    ...new Set([
      ...trackedChanged.map(normalizeRelPath),
      ...untrackedFiles.map(normalizeRelPath),
      ...(input.record.result?.changed_files ?? []).map(normalizeRelPath),
    ]),
  ].filter(Boolean);

  const extraProtected = gateCfg?.protectedPaths ?? [];
  const protectedHits = allChangedFiles.filter((file) =>
    isProtectedPath(file, extraProtected)
  );
  if (protectedHits.length > 0) {
    reasons.push(`protected_paths: ${protectedHits.join(", ")}`);
  }

  const newFiles = [
    ...new Set([
      ...addedTracked.map(normalizeRelPath),
      ...untrackedFiles.map(normalizeRelPath),
    ]),
  ].filter(Boolean);
  if (newFiles.length > 0) {
    reasons.push(`new_files: ${newFiles.join(", ")}`);
  }

  // Scan added diff lines for anti-bypass patterns.
  if (inGitRepo) {
    const addedLines = collectAddedDiffLines(repoDir, untrackedFiles);
    const compiledPatterns: Array<{ raw: string; regex: RegExp }> = [];
    for (const raw of [
      ...DEFAULT_ANTI_BYPASS_PATTERNS,
      ...(gateCfg?.antiBypassPatterns ?? []),
    ]) {
      try {
        compiledPatterns.push({ raw, regex: compilePattern(raw) });
      } catch {
        // Ignore invalid user regex without masking built-in protections.
      }
    }

    const patternHits: string[] = [];
    for (const { source, line } of addedLines) {
      for (const { raw, regex } of compiledPatterns) {
        if (regex.test(line)) {
          const tag = `${source} matches /${raw}/`;
          if (!patternHits.includes(tag)) {
            patternHits.push(tag);
          }
        }
      }
    }
    if (patternHits.length > 0) {
      reasons.push(`anti_bypass_pattern: ${patternHits.slice(0, 5).join("; ")}`);
    }
  }

  // Blast radius check.
  const maxFiles =
    gateCfg?.blastRadius?.maxFiles ?? DEFAULT_BLAST_RADIUS.maxFiles;
  const maxChangedLines =
    gateCfg?.blastRadius?.maxChangedLines ?? DEFAULT_BLAST_RADIUS.maxChangedLines;
  const changedLinesCount = inGitRepo
    ? countGitChangedLines(repoDir, untrackedFiles)
    : 0;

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
    reasons.push(
      "execution_signal: task ran via marshai_resume rework loop"
    );
  }
  if (
    input.record.status === "timed_out" ||
    input.record.status === "failed"
  ) {
    reasons.push(`execution_signal: task status=${input.record.status}`);
  }
  if (
    input.record.result &&
    input.record.result.status !== "completed"
  ) {
    reasons.push(
      `execution_signal: result.status=${input.record.result.status}`
    );
  }
  if (input.record.result && input.record.result.blockers.length > 0) {
    reasons.push(
      `execution_signal: ${input.record.result.blockers.length} unresolved blocker(s)`
    );
  }

  // Monotonic ratchet.
  const gateWeakening = evaluateMonotonicRatchet(repoDir);
  if (gateWeakening.detected) {
    for (const violation of gateWeakening.violations) {
      reasons.push(`gate_weakening: ${violation}`);
    }
  }

  const required = reasons.length > 0;
  const humanApprovalRequired = gateWeakening.human_approval_required;

  let recommendedAction: string | undefined;
  if (humanApprovalRequired) {
    recommendedAction =
      "STOP: gate_weakening detected. Escalate to human for explicit approval; do not bundle gate relaxations inside feature changes.";
  } else if (required) {
    recommendedAction =
      "Run an independent read-only marshai_review (preferring a cross-model/profile executor) before finalizing.";
  }

  return {
    reviewGate: {
      required,
      human_approval_required: humanApprovalRequired,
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
