import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { getMarshaiHome } from "./config.js";
import { stripGitLocationEnv } from "./worktree.js";
import type { GateWeakeningReport, ReviewGateDecision, StructuredTaskResult, TaskRecord } from "./types.js";

export const GATE_CONFIG_FILENAME = ".marshai-gate.json";
export const USER_GATE_POLICY_FILENAME = "gate-policy.json";
export const GATE_POLICY_ENV_VAR = "MARSHAI_GATE_POLICY";
const REPO_BUNDLED_POLICY_REL = "policies/default-gate.json";

export const DEFAULT_BLAST_RADIUS = { maxFiles: 5, maxChangedLines: 120 } as const;

const BUNDLED_DEFAULT_POLICY_PATH = fileURLToPath(new URL("../policies/default-gate.json", import.meta.url));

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

export interface EffectiveGatePolicy extends z.infer<typeof BundledGatePolicySchema> {}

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
  baselineRepoRoot?: string;
}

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

export function isProtectedPath(filePath: string, patterns: readonly string[]): boolean {
  const normalized = normalizeMatchPath(filePath);
  if (!normalized) {
    return false;
  }
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: root, env: stripGitLocationEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024,
  });
}

function rev(root: string, ...args: string[]): string | null {
  try { return git(root, "rev-parse", ...args).replace(/\r?\n$/, ""); }
  catch { return null; }
}

const gitCommonDir = (dir: string) => rev(dir, "--path-format=absolute", "--git-common-dir");
function isShippedPackRepo(root: string): boolean {
  const pkg = path.dirname(path.dirname(BUNDLED_DEFAULT_POLICY_PATH));
  const same = (a: string, b: string) => { try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch { return false; } };
  if (same(root, pkg)) return true;
  const top = rev(pkg, "--show-toplevel");
  const pc = top && same(top, pkg) ? gitCommonDir(pkg) : null, rc = pc && gitCommonDir(root);
  return Boolean(rc && pc && same(rc, pc));
}

export function resolveGitWorktreeRoot(dir: string): string {
  return rev(dir, "--show-toplevel") ?? path.resolve(dir);
}

function prefixes(rel: string): string[] {
  const parts = rel.split("/");
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

function rejectLink(file: string): never {
  throw new Error(`Repository gate policy "${file}" must not be or traverse a symlink`);
}

// Both Git commands emit NUL-terminated "mode type-or-oid oid-or-stage TAB path" records.
function policyEntries(root: string, ref: string, files: string[]): Map<string, string> {
  const wanted = new Set(files.flatMap(prefixes));
  const args = ref === "INDEX" ? ["ls-files", "-s", "-z"] : ["ls-tree", "-rtz", ref];
  const entries = new Map<string, string>();
  for (const row of git(root, ...args, "--", ...wanted).split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t");
    const name = row.slice(tab + 1);
    const [mode, second, third] = row.slice(0, tab).split(" ");
    if (!wanted.has(name)) {
      if (files.some(file => name.startsWith(file + "/"))) throw new Error(`Policy is a directory: ${name}`);
      continue;
    }
    if (mode === "120000") rejectLink(name);
    if (ref === "INDEX" && third !== "0") throw new Error(`Unmerged policy: ${name}`);
    if (!files.includes(name)) continue;
    if (!/^100(644|755)$/.test(mode)) throw new Error(`Policy must be a regular file: ${name}`);
    entries.set(name, ref === "INDEX" ? second : third);
  }
  return entries;
}

function diskPolicy(file: string, root?: string): string | null {
  if (root) {
    for (const part of prefixes(path.relative(root, file).split(path.sep).join("/"))) {
      if (fs.lstatSync(path.join(root, part), { throwIfNoEntry: false })?.isSymbolicLink()) rejectLink(part);
    }
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) rejectLink(file);
  if (!stat.isFile()) throw new Error(`Gate policy "${file}" must be a regular file`);
  return fs.readFileSync(file, "utf8");
}

function parsePolicy<T extends RepoGateConfig>(raw: string, schema: z.ZodType<T>, file: string): T {
  try {
    const config = schema.parse(JSON.parse(raw));
    for (const pattern of config.antiBypassPatterns ?? []) new RegExp(pattern, "i");
    return config;
  } catch (err) { throw new Error(`Invalid gate policy ${file}: ${err}`); }
}

// Find the checkout lexically, before following any directory links inside it.
function containingCheckout(file: string): string | undefined {
  const absolute = path.isAbsolute(file) ? file : process.cwd() + path.sep + file;
  let dir = path.parse(absolute).root;
  let owner: string | undefined;
  for (const part of absolute.slice(dir.length).split(path.sep).slice(0, -1)) {
    dir = path.join(dir, part);
    if (owner && fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) rejectLink(dir);
    if (fs.existsSync(path.join(dir, ".git"))) owner = dir;
    else if (owner && path.relative(owner, dir).split(path.sep)[0] === "..") owner = undefined;
  }
  return owner;
}

function checkoutRelPath(owner: string, file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) rejectLink(file);
  const dir = path.dirname(file);
  const target = stat ? fs.realpathSync.native(file) : fs.existsSync(dir) ? path.join(fs.realpathSync.native(dir), path.basename(file)) : null;
  return (target ? path.relative(fs.realpathSync.native(owner), target) : path.relative(owner, file)).split(path.sep).join("/");
}

function checkedFile(file: string, root = containingCheckout(file)): string | null {
  if (root) {
    const rel = checkoutRelPath(root, file);
    policyEntries(root, "INDEX", [rel]);
    const head = rev(root, "--verify", "HEAD");
    if (head) policyEntries(root, head, [rel]);
  }
  return diskPolicy(file, root);
}

function parseRepoPack(raw: string) {
  // A downstream repository can ship an overlay under the same filename.
  const parsed = JSON.parse(raw);
  if (RepoGateConfigSchema.safeParse(parsed).success && !BundledGatePolicySchema.safeParse(parsed).success) return null;
  return parsePolicy(raw, BundledGatePolicySchema, REPO_BUNDLED_POLICY_REL);
}

function readBundle(file: string): EffectiveGatePolicy {
  const raw = checkedFile(file);
  if (raw === null) throw new Error(`Missing bundled gate policy: ${file}`);
  return parsePolicy(raw, BundledGatePolicySchema, file);
}

const startupBundle = (() => {
  try { return readBundle(BUNDLED_DEFAULT_POLICY_PATH); }
  catch (err) { return new Error(String(err)); }
})();

export function loadBundledDefaultGatePolicy(policyPath = BUNDLED_DEFAULT_POLICY_PATH): EffectiveGatePolicy {
  const file = path.isAbsolute(policyPath) ? policyPath : process.cwd() + path.sep + policyPath;
  if (file !== BUNDLED_DEFAULT_POLICY_PATH) return readBundle(file);
  if (startupBundle instanceof Error) throw startupBundle;
  return structuredClone(startupBundle);
}

function userLocation(options: PolicyResolutionOptions) {
  const value = (options.env ?? process.env)[GATE_POLICY_ENV_VAR]?.trim();
  const source = `env:${GATE_POLICY_ENV_VAR}`;
  if (value && /^(off|none|disabled)$/i.test(value)) return { source: `${source}=${value.toLowerCase()}` };
  const filePath = value ? (path.isAbsolute(value) ? value : process.cwd() + path.sep + value) : path.join(options.marshaiHome ?? getMarshaiHome(), USER_GATE_POLICY_FILENAME);
  return { filePath, source: value ? `${source}(${filePath})` : `user:${filePath}`, required: Boolean(value) };
}

export function loadUserGatePolicy(options: PolicyResolutionOptions = {}): UserGatePolicyLoadResult | null {
  const { filePath, source, required } = userLocation(options);
  if (!filePath) return { config: { version: 1, enabled: false }, source };
  const raw = checkedFile(filePath);
  if (raw === null && !required) return null;
  if (raw === null) throw new Error(`Missing user gate policy: ${filePath}`);
  return { config: parsePolicy(raw, RepoGateConfigSchema, filePath), source, filePath };
}

export function loadRepoGateConfig(repoDir: string): RepoGateConfig | null {
  const file = path.join(repoDir, GATE_CONFIG_FILENAME);
  const raw = checkedFile(file);
  return raw === null ? null : parsePolicy(raw, RepoGateConfigSchema, file);
}

function merge(base: EffectiveGatePolicy, layer?: RepoGateConfig | null): EffectiveGatePolicy {
  if (!layer) return base;
  const combine = (old: string[], added: string[] = []) =>
    [...new Set([...(layer.extends === "none" ? [] : old), ...added])];
  return {
    version: 1, enabled: layer.enabled ?? base.enabled,
    alwaysRequireReview: layer.alwaysRequireReview ?? base.alwaysRequireReview,
    protectedPaths: combine(base.protectedPaths, layer.protectedPaths),
    antiBypassPatterns: combine(base.antiBypassPatterns, layer.antiBypassPatterns),
    blastRadius: { ...base.blastRadius, ...layer.blastRadius },
    ratchet: {
      testFilePatterns: combine(base.ratchet.testFilePatterns, layer.ratchet?.testFilePatterns),
      gateScriptPatterns: combine(base.ratchet.gateScriptPatterns, layer.ratchet?.gateScriptPatterns),
    },
  };
}

function policySource(policy: EffectiveGatePolicy, repo: RepoGateConfig | null, user: UserGatePolicyLoadResult | null, options: PolicyResolutionOptions) {
  const source = repo ? `repo:${GATE_CONFIG_FILENAME}` : user?.source ?? `bundled:${options.bundledPolicyPath ?? REPO_BUNDLED_POLICY_REL}`;
  return policy.enabled ? source : `disabled(${source})`;
}

export function resolveEffectiveGatePolicy(repoDir: string, options: PolicyResolutionOptions = {}) {
  const root = resolveGitWorktreeRoot(repoDir);
  const localPackPath = path.join(root, REPO_BUNDLED_POLICY_REL);
  const hasGitDir = fs.existsSync(path.join(root, ".git"));
  if (hasGitDir) {
    policyEntries(root, "INDEX", [REPO_BUNDLED_POLICY_REL, GATE_CONFIG_FILENAME]);
    const head = rev(root, "--verify", "HEAD");
    if (head) policyEntries(root, head, [REPO_BUNDLED_POLICY_REL, GATE_CONFIG_FILENAME]);
  }
  const localPack = diskPolicy(localPackPath, hasGitDir ? root : undefined);
  if (localPack !== null && (userRelativePath(root, options) !== REPO_BUNDLED_POLICY_REL || isShippedPackRepo(root))) parseRepoPack(localPack);
  const repoRaw = diskPolicy(path.join(root, GATE_CONFIG_FILENAME), hasGitDir ? root : undefined);
  const repo = repoRaw === null ? null : parsePolicy(repoRaw, RepoGateConfigSchema, path.join(root, GATE_CONFIG_FILENAME));
  const user = loadUserGatePolicy(options);
  const policy = merge(merge(loadBundledDefaultGatePolicy(options.bundledPolicyPath), user?.config), repo);
  return { policy, policySource: policySource(policy, repo, user, options) };
}

function userRelativePath(root: string, options: PolicyResolutionOptions) {
  const { filePath } = userLocation(options);
  if (!filePath) return undefined;
  const owner = containingCheckout(filePath);
  if (!owner) return undefined;
  if (fs.realpathSync(owner) !== root && gitCommonDir(owner) !== gitCommonDir(root)) return undefined;
  return checkoutRelPath(owner, filePath);
}

export function captureGateBaseline(repoDir: string, options: Pick<PolicyResolutionOptions, "marshaiHome" | "env"> = {},
  _captureOptions: { isolatedWorktree?: boolean } = {}) {
  const top = rev(repoDir, "--show-toplevel");
  const root = top ?? path.resolve(repoDir);
  const baselineGitHead = top ? rev(root, "--verify", "HEAD") : undefined;
  const errors: string[] = [];
  function capture<T>(read: () => T) {
    try { return read(); } catch (err) { errors.push(String(err)); }
  }
  const rel = capture(() => userRelativePath(root, options));
  const committed = capture(() => {
    if (!baselineGitHead || !rel) return undefined;
    const oid = policyEntries(root, baselineGitHead, [rel]).get(rel);
    return oid ? { config: parsePolicy(git(root, "cat-file", "blob", oid), RepoGateConfigSchema, rel), source: rel } : null;
  });
  return {
    baselineInGitRepo: Boolean(top), ...(top && { baselineRepoRoot: top }), baselineGitHead,
    baselineRepoPolicy: capture(() => loadRepoGateConfig(root)), baselineUserPolicy: capture(() => loadUserGatePolicy(options)),
    baselineUserPolicyRelPath: rel, baselineCommittedUserPolicy: committed,
    ...(errors.length ? { baselineLoadErrors: errors } : {}),
  };
}

function diffEffectivePolicies(before: EffectiveGatePolicy, after: EffectiveGatePolicy, violations: Set<string>, label: string) {
  for (const key of ["enabled", "alwaysRequireReview"] as const) {
    if (before[key] && !after[key]) violations.add(`${label}: ${key}=false`);
  }
  function compareList(key: string, old: string[], current: string[]) {
    for (const item of old) if (!current.includes(item)) violations.add(`${label}: removed ${key} entry "${item}"`);
  }
  for (const key of ["protectedPaths", "antiBypassPatterns"] as const) compareList(key, before[key], after[key]);
  for (const key of ["testFilePatterns", "gateScriptPatterns"] as const) compareList(`ratchet.${key}`, before.ratchet[key], after.ratchet[key]);
  for (const key of ["maxFiles", "maxChangedLines"] as const) {
    if (after.blastRadius[key] > before.blastRadius[key]) violations.add(`${label}: relaxed blastRadius.${key}`);
  }
}

function report(violations: Set<string>): GateWeakeningReport {
  return { detected: violations.size > 0, human_approval_required: violations.size > 0, violations: [...violations] };
}

interface Change { status: string; old: string; file: string; mode: string }

function readChanges(root: string, args: string[]) {
  const rows = git(root, "diff", "--no-ext-diff", "--find-renames", "--raw", "--numstat", "-z", ...args, "--").split("\0");
  const changes: Change[] = [];
  const lines = new Map<string, number>();
  for (let i = 0; rows[i];) {
    const row = rows[i++];
    if (row.startsWith(":")) {
      const [, mode, , , status] = row.split(" ");
      const old = rows[i++];
      changes.push({ status: status[0], mode, old, file: /^[RC]/.test(status) ? rows[i++] : old });
    } else {
      const [, added, removed, name] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(row)!;
      if (!name) i++; // NUL-delimited rename has separate source and destination fields.
      lines.set(name || rows[i++], (Number(added) || 0) + (Number(removed) || 0));
    }
  }
  return { args, changes, lines };
}

function inspect(root: string, options: PolicyResolutionOptions, record?: TaskRecord) {
  const violations = new Set((options.baselineLoadErrors ?? []).map(e => `baseline_policy_load_error: ${e}`));
  const reasons: string[] = [];
  const top = rev(root, "--show-toplevel");
  if (options.baselineInGitRepo && top !== root) throw new Error(`Execution checkout unavailable: ${root}`);
  const head = top ? rev(root, "--verify", "HEAD") : null;
  const base = options.baselineInGitRepo === false || options.baselineGitHead === null ? null : options.baselineGitHead ?? head;
  const bundle = loadBundledDefaultGatePolicy(options.bundledPolicyPath);
  const user = loadUserGatePolicy(options);
  const rel = options.baselineUserPolicyRelPath ?? userRelativePath(root, options);
  const skipPack = rel === REPO_BUNDLED_POLICY_REL && !isShippedPackRepo(root);
  const files = [GATE_CONFIG_FILENAME, REPO_BUNDLED_POLICY_REL, ...(rel ? [rel] : [])];
  const cache = new Map<string, string>();
  function at(ref: string | null) {
    const entries = ref && ref !== "WORK" ? policyEntries(root, ref, files) : new Map<string, string>();
    function raw(file: string) {
      if (ref === "WORK") return diskPolicy(path.join(root, file), root);
      const oid = entries.get(file);
      if (!oid) return null;
      if (!cache.has(oid)) cache.set(oid, git(root, "cat-file", "blob", oid));
      return cache.get(oid)!;
    }
    function layer(file: string) {
      const data = raw(file);
      return data === null ? null : parsePolicy(data, RepoGateConfigSchema, file);
    }
    const repo = layer(GATE_CONFIG_FILENAME);
    const userConfig = rel ? layer(rel) : user?.config ?? null;
    const effective = merge(merge(bundle, userConfig), repo);
    const packText = skipPack ? null : raw(REPO_BUNDLED_POLICY_REL);
    const pack = packText === null ? null : parseRepoPack(packText);
    return { repo, userConfig, effective, pack };
  }

  const initial = at(base);
  const committed = head === base ? initial : at(head);
  const staged = top ? at("INDEX") : committed;
  const work = at("WORK");
  const policy = merge(merge(bundle, user?.config), work.repo);
  const source = policySource(policy, work.repo, user, options);
  const snapshots = [initial, committed, staged, work];
  const policies = snapshots.map(s => s.effective);
  for (let i = 1; i < snapshots.length; i++) {
    const a = snapshots[i - 1], b = snapshots[i];
    if (a === b) continue;
    if (a.repo && !b.repo) violations.add(`Deleted ${GATE_CONFIG_FILENAME}`);
    if (a.userConfig && !b.userConfig) violations.add(`Deleted ${rel ?? "user policy"}`);
    diffEffectivePolicies(a.effective, b.effective, violations, GATE_CONFIG_FILENAME);
    if (a.pack && !options.bundledPolicyPath) {
      if (!b.pack) violations.add(`Deleted or replaced ${REPO_BUNDLED_POLICY_REL}`);
      else diffEffectivePolicies(a.pack, b.pack, violations, REPO_BUNDLED_POLICY_REL);
    }
  }
  if (options.baselineCommittedUserPolicy) {
    const committedUser = merge(merge(bundle, options.baselineCommittedUserPolicy.config), initial.repo);
    diffEffectivePolicies(committedUser, policy, violations, rel ?? "user policy");
  }
  if (rel) diffEffectivePolicies(initial.effective, policy, violations, rel);
  const launchUser = options.baselineUserPolicy;
  if (launchUser && !user) violations.add("Deleted user gate policy since launch");
  if (options.baselineRepoPolicy && !work.repo) violations.add(`Deleted ${GATE_CONFIG_FILENAME} since launch`);
  if (launchUser !== undefined || options.baselineRepoPolicy !== undefined) {
    const launch = merge(merge(bundle, launchUser === undefined ? user?.config : launchUser?.config),
      options.baselineRepoPolicy === undefined ? initial.repo : options.baselineRepoPolicy);
    policies.push(launch);
    diffEffectivePolicies(launch, policy, violations, "launch policy");
  }
  const changed = new Set(record?.result?.changed_files.map(normalizeMatchPath).filter(Boolean));
  const added = new Set<string>(), removed = new Set<string>(), hits = new Set<string>();
  let dirty = false, lineCount = 0;
  if (top) {
    const from = base ?? git(root, "hash-object", "-t", "tree", "/dev/null").trim();
    const ranges = [];
    if (head && head !== base) ranges.push(readChanges(root, [from, head]));
    const commitRange = ranges[0];
    const local = [readChanges(root, ["--cached", head ?? from]), readChanges(root, [])];
    ranges.push(...local);
    if (local.every(r => r.changes.length)) local.push(readChanges(root, [head ?? from]));
    const tests = policies.flatMap(p => p.ratchet.testFilePatterns);
    const gates = policies.flatMap(p => p.ratchet.gateScriptPatterns);
    const scan = Boolean(record && policy.enabled);
    const patterns = policy.antiBypassPatterns.map(p => new RegExp(p, "i"));
    function scanLine(line: string, file: string) {
      for (const re of patterns) if (re.test(line)) hits.add(`${file}: ${re.source}`);
    }
    for (const range of ranges) {
      for (const { status, old, file, mode } of range.changes) {
        changed.add(file);
        if ("AC".includes(status)) added.add(file);
        if ("DR".includes(status)) removed.add(old);
        for (const [kind, patterns] of [["test file", tests], ["gate script", gates]] as const) {
          if (!isProtectedPath(old, patterns)) continue;
          if (status === "D") violations.add(`Deleted ${kind}: ${old}`);
          const target = range === commitRange ? committed : range === local[0] ? staged : work;
          const boundary = kind === "test file" ? target.effective.ratchet.testFilePatterns : target.effective.ratchet.gateScriptPatterns;
          if (status === "R" && !isProtectedPath(file, boundary)) violations.add(`Renamed ${kind} outside boundary: ${old} -> ${file}`);
          if (status === "U") violations.add(`Unmerged ${kind}: ${old}`);
          if (status === "T" && !mode.startsWith("100")) violations.add(`Replaced ${kind} with non-regular file: ${file}`);
        }
      }
      if (scan && patterns.length && range.changes.length && hits.size < 5) {
        const patch = git(root, "diff", "--no-ext-diff", "--no-textconv", "-U0", ...range.args, "--");
        let file = "git-diff", hunk = false;
        for (const line of patch.split("\n")) {
          if (line.startsWith("diff --git ")) hunk = false;
          else if (line.startsWith("@@ ")) hunk = true;
          else if (!hunk && line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
          else if (hunk && line.startsWith("+")) scanLine(line.slice(1), file);
          if (hits.size >= 5) break;
        }
      }
    }
    if (scan) {
      const others = git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
      dirty = others.length > 0 || local.some(r => r.changes.length);
      for (const file of changed) lineCount += (commitRange?.lines.get(file) ?? 0) + Math.max(...local.map(r => r.lines.get(file) ?? 0));
      for (const file of others) {
        changed.add(file);
        added.add(file);
        const absolute = path.join(root, file);
        const stat = fs.lstatSync(absolute);
        if (!stat.isFile()) continue;
        if (stat.size > 50 * 1024 * 1024) {
          reasons.push(`git_diff_error: untracked file exceeds inspection limit: ${file}`);
          continue;
        }
        const data = fs.readFileSync(absolute, "utf8");
        if (!data || data.includes("\0")) continue;
        const lines = data.split(/\r?\n/);
        lineCount += lines.length;
        for (const line of lines) if (hits.size < 5) scanLine(line, file);
      }
    }
  }
  if (record && policy.enabled) {
    if (policy.alwaysRequireReview) reasons.push(`always_require_review: ${source}`);
    const protectedFiles = [...new Set([...changed, ...removed])].filter(f => isProtectedPath(f, policy.protectedPaths));
    if (protectedFiles.length) reasons.push(`protected_paths: ${protectedFiles.join(", ")}`);
    if (added.size) reasons.push(`new_files: ${[...added].join(", ")}`);
    if (hits.size) reasons.push(`anti_bypass_pattern: ${[...hits].join("; ")}`);
    if (removed.size) reasons.push(`blast_radius: deleted or renamed files (${[...removed].join(", ")})`);
    if (changed.size > policy.blastRadius.maxFiles) reasons.push(`blast_radius: ${changed.size} changed files exceeds threshold (${policy.blastRadius.maxFiles})`);
    if (lineCount > policy.blastRadius.maxChangedLines) reasons.push(`blast_radius: ${lineCount} changed lines exceeds threshold (${policy.blastRadius.maxChangedLines})`);
    if (record.kind === "resume") reasons.push("execution_signal: marshai_resume");
    if (["failed", "timed_out"].includes(record.status)) reasons.push(`execution_signal: task status=${record.status}`);
    if (record.result && record.result.status !== "completed") reasons.push(`execution_signal: result.status=${record.result.status}`);
    if (record.result?.blockers.length) reasons.push(`execution_signal: ${record.result.blockers.length} unresolved blocker(s)`);
  }
  return { gateWeakening: report(violations), reasons, source, base, head, dirty, top, disabled: !policy.enabled };
}

export function evaluateMonotonicRatchet(repoDir: string, options: PolicyResolutionOptions = {}): GateWeakeningReport {
  try { return inspect(options.baselineRepoRoot ?? resolveGitWorktreeRoot(repoDir), options).gateWeakening; }
  catch (err) { return report(new Set([`policy_load_error: ${err}`])); }
}

function verifyReportedExecutionWorktree(record: TaskRecord): string {
  if (!record.worktreePath) throw new Error("missing execution worktree path");
  const root = fs.realpathSync(record.worktreePath);
  const top = rev(root, "--show-toplevel");
  if (!top || fs.realpathSync(top) !== root) throw new Error(`invalid Git worktree: ${root}`);
  const caller = rev(record.cwd, "--show-toplevel");
  const common = (dir: string) => fs.realpathSync(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\r?\n$/, ""));
  if (!caller || fs.realpathSync(caller) === root || common(root) !== common(caller)) {
    throw new Error(`expected a separate worktree of the caller repository: ${root}`);
  }
  return root;
}

export function evaluateReviewGate(input: { record: TaskRecord; repoDir?: string; policyOptions?: PolicyResolutionOptions }):
  { reviewGate: ReviewGateDecision; gateWeakening: GateWeakeningReport } {
  const { record, policyOptions: options = {} } = input;
  let root: string;
  try {
    root = record.worktree ? verifyReportedExecutionWorktree(record)
      : options.baselineRepoRoot ?? resolveGitWorktreeRoot(input.repoDir ?? record.cwd);
  } catch (err) {
    const gateWeakening = report(new Set(options.baselineLoadErrors));
    return { gateWeakening, reviewGate: { required: true, human_approval_required: gateWeakening.detected,
      policy_source: "error:worktree_unavailable", reasons: [`worktree_unavailable: ${err}`, ...gateWeakening.violations],
      recommended_action: "Inspect execution logs and locate the execution checkout before finalizing." } };
  }
  try {
    const { gateWeakening, reasons, source, base, head, dirty, top, disabled } = inspect(root, options, record);
    reasons.push(...gateWeakening.violations.map(v => `gate_weakening: ${v}`));
    let action: string | undefined;
    if (gateWeakening.detected) action = "STOP: gate_weakening detected. Escalate to human for explicit approval.";
    else if (reasons.length) {
      action = "Run an independent read-only marshai_review";
      if (head && base !== head) {
        const ancestor = base && spawnSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: root, env: stripGitLocationEnv(process.env) }).status === 0;
        if (ancestor) action += ` with base: "${base}" (covering ${base}..${head})`;
        else {
          const from = base ?? git(root, "hash-object", "-t", "tree", "/dev/null").trim();
          action += ` inspecting ${base ? "diverged or rewound HEAD" : "full initial history"} (git diff ${from} ${head})`;
        }
        if (dirty) action += " and remaining uncommitted changes";
      }
    }
    return { gateWeakening, reviewGate: { required: reasons.length > 0, human_approval_required: gateWeakening.detected,
      policy_source: source, reasons, ...(disabled && { disabled }), ...(base && { base_commit: base }),
      ...(head && { head_commit: head }), ...(top && { has_uncommitted_changes: dirty }), ...(action && { recommended_action: action }) } };
  } catch (err) {
    const reason = `policy_load_error: ${err}`;
    return { gateWeakening: report(new Set([reason])), reviewGate: { required: true, human_approval_required: true,
      policy_source: "error:policy_load_failed", reasons: [reason, `gate_weakening: ${reason}`],
      recommended_action: "STOP: gate_weakening detected. Resolve the inspection error or escalate to human for explicit approval." } };
  }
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
