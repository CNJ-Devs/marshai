const ROLLBACK_SENSITIVE_RULES = [
  {
    match: (f) => f === "src/config.ts",
    reason: "Persisted user config schema (~/.config/marshai/config.json) changed; revert may break existing configs or timeouts/profiles.",
  },
  {
    match: (f) => f === "src/store.ts",
    reason: "Persisted task store layout or record schema (~/.config/marshai/tasks/) changed; revert may break reading saved tasks.",
  },
  {
    match: (f) => f === "src/legion/store.ts",
    reason: "Persisted legion board/member/plan/wargame store layout changed; revert may break active or historical legions.",
  },
  {
    match: (f) =>
      f === "src/takeover-store.ts" ||
      f === "src/commanders.ts" ||
      f === "src/worktree-lease.ts",
    reason: "Persisted MARSHAI_HOME state (takeovers, commander index, or worktree leases) changed; revert may break reading or coordinating runtime state.",
  },
  {
    match: (f) => f === "schemas/task-result.schema.json" || f === "src/schema.ts",
    reason: "Structured task result JSON schema contract changed; revert may break callers or stored results.",
  },
  {
    match: (f) =>
      f === "src/server.ts" ||
      f === "src/ui/mcp-app.ts" ||
      f === "src/legion/tools.ts",
    reason: "Public MCP tool, resource, or app-only tool contract changed; verify host/client backward compatibility before reverting.",
  },
  {
    match: (f) => f === "src/setup.ts",
    reason: "Host setup/config installer logic changed; revert may leave installed host MCP entries or skill symlinks out of sync.",
  },
  {
    match: (f) => f === "package.json",
    reason: "Package scripts, bin, files, or dependencies changed; verify lockfile, published tarball contents, and CI gates.",
  },
];

export default function checkRollback({ files }) {
  const list = Array.isArray(files) ? files : [];
  const reasons = [];
  for (const rule of ROLLBACK_SENSITIVE_RULES) {
    const matched = list.filter(rule.match);
    if (matched.length > 0) {
      reasons.push(`${rule.reason} (${matched.join(", ")})`);
    }
  }
  return { required: reasons.length > 0, reasons };
}
