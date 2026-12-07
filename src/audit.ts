const TEST_OR_GATE_PATTERNS: RegExp[] = [
  /(^|\/)(tests?|__tests__|e2e|spec|specs)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /^(\.github\/workflows\/|scripts\/(verify|check|gate))/i,
  /(^|\/)(vitest|jest|playwright|cypress)\.config\.[cm]?[jt]s$/i,
  /(^|\/)schemas\/.*\.schema\.json$/i,
  /^(AGENTS|CLAUDE)\.md$/i,
];

/** Returns true when a changed file path belongs to tests, quality gates, schemas, or agent contract docs. */
export function isTestOrGateFile(filePath: string): boolean {
  const normalized = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!normalized) {
    return false;
  }
  return TEST_OR_GATE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Returns deduplicated test/gate/contract paths modified in an executor result. */
export function detectTouchedGateOrTestFiles(
  changedFiles?: readonly string[]
): string[] {
  if (!changedFiles?.length) {
    return [];
  }
  const seen = new Set<string>();
  const touched: string[] = [];
  for (const file of changedFiles) {
    if (isTestOrGateFile(file) && !seen.has(file)) {
      seen.add(file);
      touched.push(file);
    }
  }
  return touched;
}
