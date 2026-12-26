#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_CONFIG_PATH = 'trust-gates.json';
export const BASELINE_CONFIG_FILENAME = 'trust-gates.baseline.json';
export const RECEIPT_ENV_VAR = 'TRUST_GATES_RECEIPT_PATH';
export const VALID_MODES = new Set(['uncommitted', 'branch']);
const CONFIG_ALLOWED_KEYS = new Set(['version', 'receiptPath', 'gates']);
const CHANGE_GATES_ALLOWED_KEYS = new Set(['version', 'gates']);
const OVERRIDE_ALLOWED_KEYS = new Set(['version', 'receiptPath']);
const HASH16_RE = /^[0-9a-f]{16}$/;

const TEST_FILE_RE = /(?:(^|\/)(tests?|__tests__|e2e|spec|specs)\/.*|\.(test|spec)\.[^/]+$)/i;
const GATE_FILE_RE =
  /^(?:Makefile|\.github\/workflows\/.+|\.gitlab-ci\.yml|\.gitlab\/ci\/.+|(?:skills\/[^/]+\/)?scripts\/(?:verify|check-|smoke-test|gate|run-).*)$/i;
const ASSERT_RE = new RegExp(
  '(?:\\b(?:expect|assert(?:\\.[a-zA-Z0-9_]+)?)\\s*\\(|\\bassert(?:_eq|_ne|_matches)?!\\s*\\(' +
    '|(?:^|\\n)[ \\t]*assert\\b|\\bprocess\\.exit\\s*\\(|\\bsys\\.exit\\s*\\(|\\bexit\\s+1\\b|\\bthrow\\b)',
  'g'
);
const SKIP_SOURCE_RE = new RegExp(
  '(?:\\bt\\.(?:skip|todo)\\s*\\(|\\.(?:skip|todo|only)\\s*\\(|\\b(?:xit|xtest|xdescribe|fit|fdescribe)\\s*\\(' +
    '|\\{[^}\\r\\n]*\\b(?:skip|todo|only)\\s*:\\s*(?:true\\b|[\'"]))',
  'g'
);
const CI_DEMOTION_RE = new RegExp(
  '(?:(?:^[ \\t]*(?:-\\s+)?|[{,]\\s*)(?:' +
    'continue-on-error\\s*:\\s*(?:"|\')?true\\b' +
    '|if\\s*:\\s*(?:"|\')?false\\b' +
    '|allow_failure\\s*:\\s*(?:"|\')?true\\b' +
    '|when\\s*:\\s*(?:"|\')?(?:never|manual)\\b' +
    '|exit_codes\\s*:' +
  ')|\\|\\|\\s*true\\b)',
  'gim'
);
const CI_STEP_RE = /^[ \t]*(?:-\s*)?(?:run|uses)\s*:/gm;
const GITLAB_CI_FILE_RE = /^(?:\.gitlab-ci\.yml|\.gitlab\/ci\/.+)$/i;
const GITLAB_RESERVED_KEYS = new Set([
  'stages', 'variables', 'default', 'include', 'workflow', 'image',
  'services', 'before_script', 'after_script', 'cache', 'spec',
]);
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });

const normalizeRelPath = (p) => {
  const s = process.platform === 'win32' ? String(p ?? '').replace(/\\/g, '/') : String(p ?? '');
  return s.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
};

const isTestFilePath = p => TEST_FILE_RE.test(normalizeRelPath(p));
const isCriticalGateFile = p => GATE_FILE_RE.test(normalizeRelPath(p));
const countMatches = (text, re) => (text.match(re) ?? []).length;
const toGitRootPath = (prefix, rel) => [prefix, normalizeRelPath(rel)].filter(Boolean).join('/');
function toRepoRelPath(prefix, topPath) {
  const n = normalizeRelPath(topPath);
  if (!prefix) return n;
  if (n === prefix) return '';
  if (n.startsWith(`${prefix}/`)) return n.slice(prefix.length + 1);
  return n;
}

function execGit(repoDir, args, strict = false, encoding = 'utf8') {
  try {
    return execFileSync('git', args, {
      cwd: repoDir, encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  } catch (err) {
    if (err?.code === 'ENOBUFS') {
      throw new Error(`git_diff_overflow: git ${args[0] ?? 'command'} output exceeded ${GIT_MAX_BUFFER} bytes`);
    }
    if (!strict) return null;
    const msg = (typeof err?.stderr === 'string' && err.stderr.trim())
      || (Buffer.isBuffer(err?.stderr) && err.stderr.toString('utf8').trim())
      || (err instanceof Error ? err.message : String(err));
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
}

const gitQuoted = (repoDir, args) => execGit(repoDir, ['-c', 'core.quotepath=false', ...args], true);
const gitBuf = (repoDir, args) => execGit(repoDir, ['-c', 'core.quotepath=false', ...args], true, 'buffer');
function gitNulTokens(repoDir, args) {
  const dashIdx = args.indexOf('--');
  const full = dashIdx >= 0 ? [...args.slice(0, dashIdx), '-z', ...args.slice(dashIdx)] : [...args, '-z'];
  const raw = gitBuf(repoDir, full);
  try { return UTF8_STRICT.decode(raw).split('\0'); }
  catch { throw new Error('non_utf8_git_path: non-UTF-8 filename in git status/diff cannot be evaluated safely'); }
}
const showGitFile = (repoDir, prefix, ref, rel) => execGit(repoDir, ['show', `${ref}:${toGitRootPath(prefix, rel)}`]);
const isGitTreeSymlink = (repoDir, ref, rel) =>
  execGit(repoDir, ['ls-tree', '-z', ref, '--', rel])?.startsWith('120000 ') ?? false;
function resolveCommit(repoDir, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  return execGit(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim() || null;
}

export function isSymlink(absPath) {
  try { return fs.lstatSync(absPath).isSymbolicLink(); } catch { return false; }
}

export function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl)); }
  catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl)); }
}

export function parseCommonCli(usage, extraOptions = {}) {
  try {
    const { values } = parseArgs({
      options: {
        repo: { type: 'string', default: process.cwd() }, base: { type: 'string' },
        mode: { type: 'string', default: 'uncommitted' }, branch: { type: 'boolean', default: false },
        config: { type: 'string' }, workspace: { type: 'string' }, 'base-config': { type: 'string' },
        'change-gates': { type: 'string' }, 'expected-change-hash': { type: 'string' },
        'human-approved': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }, ...extraOptions,
      },
    });
    if (values.help) { process.stdout.write(usage); return null; }
    return { ...values, mode: values.branch ? 'branch' : values.mode };
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n${usage}`);
    process.exitCode = 1;
    return null;
  }
}

// Track quotes and flow delimiters across lines so CI triggers and jobs can be checked without a YAML dependency.
function scanYamlSyntaxLine(line, st) {
  let [esc, stripped, justClosed] = [false, '', false];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (st.quote) {
      if (esc) esc = false;
      else if (st.quote === '"' && ch === '\\') esc = true;
      else if (st.quote === "'" && ch === "'" && line[i + 1] === "'") { stripped += ch; i += 1; }
      else if (ch === st.quote) { st.quote = null; justClosed = true; }
      stripped += ch;
      continue;
    }
    if (justClosed && !/\s/.test(ch)) {
      if (ch === '#') break;
      if (!/[:,\]\}]/.test(ch)) st.yamlError ??= 'unexpected trailing text after closing quote';
      justClosed = false;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    const prev = stripped.trimEnd();
    const flowCtx = st.stack.length > 0 || prev === '' || /[:\-]$/.test(prev);
    if ((ch === '"' || ch === "'") && (prev === '' || /[:[\{-]$/.test(prev) || (st.stack.length && prev.endsWith(',')))) {
      st.quote = ch;
    } else if ((ch === '[' || ch === '{') && flowCtx) st.stack.push(ch);
    else if ((ch === ']' || ch === '}') && flowCtx && st.stack.pop() !== (ch === ']' ? '[' : '{')) {
      st.yamlError ??= `unexpected closing "${ch}"`;
    }
    stripped += ch;
  }
  return stripped;
}

function inspectCiWorkflowYaml(yamlText) {
  const [triggers, jobs] = [new Set(), new Set()];
  const st = { stack: [], quote: null, yamlError: null };
  let [section, sectionIndent, inFlowSeq, blockIndent, hasContent] = [null, null, false, null, false];
  const addFlow = txt => txt.replace(/^\[|\]$/g, '').split(',').forEach((tok) => {
    const k = tok.trim().replace(/^['"]|['"]$/g, '');
    if (k) triggers.add(k);
  });

  for (const line of String(yamlText ?? '').split(/\r?\n/)) {
    const emptyOrComment = !line.trim() || /^\s*#/.test(line);
    if (st.quote === null && emptyOrComment) continue;
    hasContent = true;
    if (st.quote === null && /^\t/.test(line)) st.yamlError ??= 'leading tab indentation is invalid in YAML';
    const indent = line.match(/^(\s*)/)[1].length;
    if (blockIndent !== null) { if (indent > blockIndent) continue; blockIndent = null; }
    const stripped = scanYamlSyntaxLine(line, st);
    if (st.quote === null && st.stack.length === 0 && /:\s*[|>][+-]?\d*\s*$/.test(stripped)) blockIndent = indent;
    if (emptyOrComment) continue;

    if (indent === 0 && !/^-/.test(line) && !inFlowSeq) {
      sectionIndent = null;
      const onMatch = stripped.match(/^(?:"on"|'on'|on)\s*:\s*(.*)$/);
      section = onMatch ? 'on' : (/^jobs\s*:/.test(line) ? 'jobs' : null);
      const inline = onMatch?.[1]?.trim();
      if (inline) { addFlow(inline); inFlowSeq = inline.startsWith('[') && !inline.endsWith(']'); }
      continue;
    }
    if (section === 'on' && (inFlowSeq || stripped.trim().startsWith('['))) {
      const flowTrim = stripped.trim();
      const closeIdx = flowTrim.indexOf(']');
      addFlow(closeIdx >= 0 ? flowTrim.slice(0, closeIdx + 1) : flowTrim);
      inFlowSeq = closeIdx < 0;
    } else if (section) {
      sectionIndent ??= indent;
      if (indent === sectionIndent) {
        const m = (section === 'on' ? stripped : line).match(
          section === 'on'
            ? /^\s*(?:-\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))\s*(?::|\s*$)/
            : /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_.-]+))\s*:/
        );
        if (m) (section === 'on' ? triggers : jobs).add(m[1] ?? m[2] ?? m[3]);
      }
    }
  }
  if (!hasContent) st.yamlError ??= 'empty YAML';
  else if (st.quote !== null) st.yamlError ??= `unclosed quote (${st.quote})`;
  else if (st.stack.length > 0) st.yamlError ??= `unclosed "${st.stack.at(-1)}"`;
  return { triggers, jobs, steps: countMatches(yamlText, CI_STEP_RE), yamlError: st.yamlError };
}

function inspectGitLabCiYaml(yamlText) {
  const jobs = new Set();
  const jobSteps = new Map();
  const st = { stack: [], quote: null, yamlError: null };
  let [curJob, scriptIndent, blockIndent, hasContent] = [null, null, null, false];
  const bump = (n = 1) => {
    if (curJob && !curJob.startsWith('.')) jobSteps.set(curJob, (jobSteps.get(curJob) ?? 0) + n);
  };

  for (const line of String(yamlText ?? '').split(/\r?\n/)) {
    const emptyOrComment = !line.trim() || /^\s*#/.test(line);
    if (st.quote === null && emptyOrComment) continue;
    hasContent = true;
    if (st.quote === null && /^\t/.test(line)) st.yamlError ??= 'leading tab indentation is invalid in YAML';
    const indent = line.match(/^(\s*)/)[1].length;
    if (blockIndent !== null) { if (indent > blockIndent) continue; blockIndent = null; }
    const stripped = scanYamlSyntaxLine(line, st);
    if (st.quote === null && st.stack.length === 0 && /:\s*[|>][+-]?\d*\s*$/.test(stripped)) blockIndent = indent;
    if (emptyOrComment) continue;

    if (indent === 0 && !/^-/.test(line)) {
      scriptIndent = null;
      const keyMatch = stripped.match(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^:\r\n]+(?::[^:\s\r\n]+)*)):(?:\s|$)/);
      const key = keyMatch ? (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3]).trim() : null;
      curJob = key && !GITLAB_RESERVED_KEYS.has(key) ? key : null;
      if (curJob) {
        jobs.add(curJob);
        if (!curJob.startsWith('.') && !jobSteps.has(curJob)) jobSteps.set(curJob, 0);
      }
      continue;
    }
    if (!curJob) continue;
    if (scriptIndent !== null && indent <= scriptIndent && !/^\s*-/.test(stripped)) scriptIndent = null;
    const scriptMatch = stripped.match(/^[ \t]*script\s*:\s*(.*)$/);
    if (scriptMatch) {
      scriptIndent = indent;
      const val = scriptMatch[1].trim();
      if (val && !/^(?:\[\s*\]|null|~|""|'')$/i.test(val)) {
        if (val.startsWith('[') && val.endsWith(']')) {
          const items = val.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
          bump(items.length);
        } else {
          bump(1);
        }
      }
      continue;
    }
    if (scriptIndent !== null && /^\s*-\s+\S/.test(stripped)) bump(1);
  }
  if (!hasContent) st.yamlError ??= 'empty YAML';
  else if (st.quote !== null) st.yamlError ??= `unclosed quote (${st.quote})`;
  else if (st.stack.length > 0) st.yamlError ??= `unclosed "${st.stack.at(-1)}"`;
  return { jobs, jobSteps, yamlError: st.yamlError };
}

export function validateRepoAndBase(repoDir = process.cwd(), baseRef = undefined, { mode = 'uncommitted' } = {}) {
  const resolvedDir = path.resolve(repoDir);
  const fail = (error, extra = {}) => ({ ok: false, resolvedDir, error, ...extra });
  if (!VALID_MODES.has(mode)) return fail(`Invalid mode "${mode}" (expected uncommitted or branch)`);
  try {
    if (!fs.statSync(resolvedDir).isDirectory()) return fail(`Repository path is not a directory: ${resolvedDir}`);
  } catch { return fail(`Repository directory does not exist: ${resolvedDir}`); }

  // Resolve macOS aliases such as /tmp before comparing paths with Git’s physical worktree root.
  const realRepoDir = fs.realpathSync(resolvedDir);
  if (execGit(realRepoDir, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') {
    return fail(`Not a Git work-tree: ${resolvedDir}`, { realRepoDir });
  }
  const gitTop = fs.realpathSync(execGit(realRepoDir, ['rev-parse', '--show-toplevel'], true).trim());
  const repoPrefix = normalizeRelPath(path.relative(gitTop, realRepoDir));

  let [ref, baseCommit, headCommit] = [baseRef ?? null, null, null];
  if (mode === 'branch') {
    if (baseRef === undefined) return fail('Branch mode requires explicit --base <commit>', { realRepoDir });
    [baseCommit, headCommit] = [resolveCommit(realRepoDir, baseRef), resolveCommit(realRepoDir, 'HEAD')];
    if (!baseCommit) return fail(`Invalid base ref: ${baseRef}`, { realRepoDir });
    if (!headCommit) return fail('Branch mode requires a valid HEAD commit', { realRepoDir });
    const subSt = execGit(realRepoDir, ['submodule', '--quiet', 'foreach', '--recursive', 'git status --porcelain -uall .'], true);
    if (gitQuoted(realRepoDir, ['status', '--porcelain', '-z', '-uall', '--', '.']).length > 0 || subSt.trim().length > 0) {
      return fail('dirty_worktree_in_branch_mode: clean or commit local edits before branch diff', { realRepoDir });
    }
  } else if (baseRef !== undefined) {
    baseCommit = resolveCommit(realRepoDir, baseRef);
    if (!baseCommit) return fail(`Invalid base ref: ${baseRef}`, { realRepoDir });
    headCommit = resolveCommit(realRepoDir, 'HEAD');
  } else {
    headCommit = resolveCommit(realRepoDir, 'HEAD');
    if (headCommit) [ref, baseCommit] = ['HEAD', headCommit];
    else {
      // Only a successful, empty history query permits an unresolved HEAD to serve as an unborn baseline.
      const rev = execGit(realRepoDir, ['rev-list', '-n', '1', '--all']);
      if (rev === null || rev.trim() !== '') return fail('Invalid HEAD', { realRepoDir });
    }
  }
  return { ok: true, resolvedDir, realRepoDir, repoPrefix, mode, baseRef: ref, baseCommit, headCommit, baseExists: baseCommit !== null };
}

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isOptBool = v => v === undefined || typeof v === 'boolean';
const isOptPosInt = v => v === undefined || (Number.isInteger(v) && v >= 1);
const reqCfg = (cond, msg) => { if (!cond) throw new Error(msg); };

export function validateReceiptPathValue(val, label) {
  if (val === undefined || val === null) return;
  if (typeof val !== 'string') throw new Error(`${label} must be a non-empty file path string or null`);
  const trimmed = val.trim();
  if (
    !trimmed || trimmed.includes('\0') || trimmed === '~'
    || /(?:^|[\\/])\.{1,2}$/.test(trimmed) || /[\\/]$/.test(trimmed)
  ) {
    throw new Error(`${label} must be a non-empty file path string or null`);
  }
}

export function deriveLocalConfigPath(configPath = DEFAULT_CONFIG_PATH) {
  const raw = String(configPath ?? '').trim() || DEFAULT_CONFIG_PATH;
  return /\.json$/i.test(raw) ? raw.replace(/\.json$/i, '.local.json') : `${raw}.local`;
}

export function getDefaultGlobalConfigPath(env = process.env) {
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(os.homedir(), '.config');
  return path.join(xdg, 'trust-gates', 'config.json');
}

export function expandHomePath(p) {
  if (typeof p !== 'string') return p;
  const trimmed = p.trim();
  if (trimmed === '~' || /^~[\\/]+$/.test(trimmed)) {
    throw new Error(`Invalid home path "${p}": bare "~" and "~/" are not allowed`);
  }
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    const expanded = path.join(os.homedir(), trimmed.slice(2));
    if (path.resolve(expanded) === path.resolve(os.homedir())) {
      throw new Error(`Invalid home path "${p}": bare "~" and "~/" are not allowed`);
    }
    return expanded;
  }
  return p;
}

export function normalizeCliPath(raw, label, { allowTrailingSlash = false } = {}) {
  reqCfg(typeof raw === 'string', `${label} must be a non-empty path string`);
  const trimmed = raw.trim();
  reqCfg(Boolean(trimmed) && !trimmed.includes('\0'), `${label} must be a non-empty path string`);
  reqCfg(trimmed !== '~' && !/^~[\\/]+$/.test(trimmed), `${label} must not be bare "~" or "~/"`);
  if (!allowTrailingSlash) {
    reqCfg(!/[\\/]$/.test(trimmed) && !/(?:^|[\\/])\.{1,2}$/.test(trimmed),
      `${label} must be a file path, not a directory`);
  }
  const expanded = expandHomePath(trimmed);
  if (trimmed.startsWith('~') && path.resolve(expanded) === path.resolve(os.homedir())) {
    throw new Error(`${label} must not resolve to bare home directory ("~/" or "~/./")`);
  }
  return expanded;
}

const caseFoldPath = p => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);

function isSameOrSubpath(parent, child) {
  const rel = path.relative(caseFoldPath(parent), caseFoldPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function findSymlinkInPath(absPath) {
  const resolved = path.resolve(absPath);
  let norm = resolved;
  if (process.platform === 'darwin') {
    // Resolve only macOS system aliases so later symlink components remain visible to path guards.
    const lower = norm.toLowerCase();
    for (const r of ['/tmp', '/var', '/etc']) {
      if (lower === r || lower.startsWith(`${r}${path.sep}`)) {
        try { norm = fs.realpathSync(r) + norm.slice(r.length); } catch {}
        break;
      }
    }
  }
  if (isSymlink(resolved) || isSymlink(norm)) return resolved;
  for (let cur = path.dirname(norm); cur && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    if (isSymlink(cur)) return cur;
  }
  return null;
}

export function checkFileTypeIfExists(absPath, label, kind) {
  let st;
  try { st = fs.lstatSync(absPath); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    return `Cannot inspect ${label}: ${absPath} (${err.message})`;
  }
  if (st.isSymbolicLink()) return `${label} must not be a symbolic link: ${absPath}`;
  if (kind === 'file' && !st.isFile()) return `${label} must be a regular file: ${absPath}`;
  if (kind === 'dir' && !st.isDirectory()) return `${label} must be a directory: ${absPath}`;
  return null;
}

function readRegularFileBytes(absPath, label, { checkAncestors = true } = {}) {
  if (checkAncestors) {
    const symHit = findSymlinkInPath(absPath);
    reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
  } else {
    reqCfg(!isSymlink(absPath), `${label} must not be a symbolic link`);
  }
  const typeErr = checkFileTypeIfExists(absPath, label, 'file');
  reqCfg(!typeErr, typeErr);
  let fd;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try { fd = fs.openSync(absPath, flags); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') throw new Error(`${label} must not be a symbolic link: ${absPath}`);
    throw err;
  }
  try {
    reqCfg(fs.fstatSync(fd).isFile(), `${label} must be a regular file: ${absPath}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function readRegularFileUtf8(absPath, label, { checkAncestors = true } = {}) {
  const raw = readRegularFileBytes(absPath, label, { checkAncestors });
  return raw === null ? null : raw.toString('utf8');
}

function collectGitMetadataRoots(realRepoDir) {
  const roots = new Set();
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    roots.add(abs);
    try { roots.add(fs.realpathSync(abs)); } catch {}
  };
  const gitDirRaw = execGit(realRepoDir, ['rev-parse', '--absolute-git-dir']);
  if (gitDirRaw) add(gitDirRaw.trim());
  const commonDirRaw = execGit(realRepoDir, ['rev-parse', '--git-common-dir']);
  if (commonDirRaw) {
    const cd = commonDirRaw.trim();
    add(path.isAbsolute(cd) ? cd : path.resolve(realRepoDir, cd));
  }
  return [...roots];
}

function collectRepoForbiddenRoots(realRepoDir) {
  const roots = new Set();
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    roots.add(abs);
    try { roots.add(fs.realpathSync(abs)); } catch {}
  };
  add(realRepoDir);
  const gitTopRaw = execGit(realRepoDir, ['rev-parse', '--show-toplevel']);
  const gitTop = gitTopRaw ? gitTopRaw.trim() : null;
  if (gitTop) add(gitTop);
  for (const m of collectGitMetadataRoots(realRepoDir)) add(m);

  // Walk enclosing submodule superprojects (with cycle guard).
  let cur = gitTop || realRepoDir;
  const seen = new Set();
  for (;;) {
    const key = caseFoldPath(cur);
    if (seen.has(key)) break;
    seen.add(key);
    const superRaw = execGit(cur, ['rev-parse', '--show-superproject-working-tree']);
    const superTop = superRaw ? superRaw.trim() : '';
    if (!superTop) break;
    add(superTop);
    for (const m of collectGitMetadataRoots(superTop)) add(m);
    cur = superTop;
  }
  return { gitTop: gitTop ? resolveCanonicalPath(gitTop) : resolveCanonicalPath(realRepoDir), roots: [...roots] };
}

export function checkExternalPathContainment(
  absPath, label, realRepoDir, { disallowAncestorOfRepo = false, forbiddenRoots = null } = {}
) {
  const { gitTop, roots } = forbiddenRoots ?? collectRepoForbiddenRoots(realRepoDir);
  const resolved = path.resolve(absPath);
  const canonical = resolveCanonicalPath(resolved);

  for (const root of roots) {
    if (isSameOrSubpath(root, canonical) || isSameOrSubpath(root, resolved)) {
      return `${label} must be outside target repository and Git metadata: ${resolved} (inside ${root})`;
    }
  }
  if (disallowAncestorOfRepo && (isSameOrSubpath(canonical, gitTop) || isSameOrSubpath(resolved, gitTop))) {
    return `${label} must not enclose target repository: ${resolved} (encloses ${gitTop})`;
  }

  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    let probeDir = probe;
    try { if (!fs.statSync(probe).isDirectory()) probeDir = path.dirname(probe); } catch { probeDir = path.dirname(probe); }
    const probeTopRaw = execGit(probeDir, ['rev-parse', '--show-toplevel']);
    if (probeTopRaw) {
      const probeTop = resolveCanonicalPath(probeTopRaw.trim());
      if (isSameOrSubpath(probeTop, gitTop)) {
        return `${label} must not be inside an enclosing parent repository of target: ${resolved} (enclosing repo ${probeTop})`;
      }
    }
    const probeGitDirRaw = execGit(probeDir, ['rev-parse', '--absolute-git-dir']);
    if (probeGitDirRaw) {
      const probeGitDir = resolveCanonicalPath(probeGitDirRaw.trim());
      const probeParent = path.dirname(probeGitDir);
      if (
        isSameOrSubpath(probeGitDir, gitTop)
        || (path.basename(probeGitDir) === '.git' && isSameOrSubpath(probeParent, gitTop))
      ) {
        return `${label} must not be inside an enclosing parent repository Git directory: ${resolved} (${probeGitDir})`;
      }
    }
  }
  return null;
}

function assertSafeExternalFilePath(absPath, label, realRepoDir, forbiddenRoots, { mustExist = false } = {}) {
  const symHit = findSymlinkInPath(absPath);
  reqCfg(!symHit, `${label} must not be or traverse a symbolic link: ${symHit}`);
  const typeErr = checkFileTypeIfExists(absPath, label, 'file');
  reqCfg(!typeErr, typeErr);
  if (mustExist) reqCfg(fs.existsSync(absPath), `${label} does not exist: ${absPath}`);
  const contErr = checkExternalPathContainment(absPath, label, realRepoDir, { forbiddenRoots });
  reqCfg(!contErr, contErr);
}

export function resolveExternalContext({
  realRepoDir, workspaceDir = undefined, configPath = undefined, baseConfigPath = undefined,
} = {}) {
  const hasWorkspace = workspaceDir !== undefined;
  const hasBaseConfig = baseConfigPath !== undefined;
  if (!hasWorkspace && !hasBaseConfig) {
    return { externalMode: false, absWorkspace: null, absConfig: null, absBaseConfig: null, baselinePath: null, displayConfig: configPath ?? DEFAULT_CONFIG_PATH };
  }
  const forbiddenRoots = collectRepoForbiddenRoots(realRepoDir);
  let absWorkspace = null;
  if (hasWorkspace) {
    const expandedWs = normalizeCliPath(workspaceDir, '--workspace', { allowTrailingSlash: true });
    absWorkspace = path.resolve(expandedWs);
    const symHit = findSymlinkInPath(absWorkspace);
    reqCfg(!symHit, `--workspace must not be or traverse a symbolic link: ${symHit}`);
    const dirErr = checkFileTypeIfExists(absWorkspace, '--workspace', 'dir');
    reqCfg(!dirErr, dirErr);
    const contErr = checkExternalPathContainment(absWorkspace, '--workspace', realRepoDir, {
      disallowAncestorOfRepo: true, forbiddenRoots,
    });
    reqCfg(!contErr, contErr);
  }

  let absConfig = null;
  let displayConfig = configPath ?? DEFAULT_CONFIG_PATH;
  if (hasWorkspace) {
    if (configPath === undefined) {
      absConfig = path.join(absWorkspace, DEFAULT_CONFIG_PATH);
    } else {
      const expandedCfg = normalizeCliPath(configPath, '--config');
      absConfig = path.isAbsolute(expandedCfg) ? path.resolve(expandedCfg) : path.resolve(absWorkspace, expandedCfg);
    }
    displayConfig = absConfig;
    assertSafeExternalFilePath(absConfig, '--config', realRepoDir, forbiddenRoots);
  } else if (configPath !== undefined) {
    const expandedCfg = normalizeCliPath(configPath, '--config');
    displayConfig = expandedCfg;
  }

  let absBaseConfig = null;
  if (hasBaseConfig) {
    const expandedBase = normalizeCliPath(baseConfigPath, '--base-config');
    absBaseConfig = hasWorkspace && !path.isAbsolute(expandedBase)
      ? path.resolve(absWorkspace, expandedBase)
      : path.resolve(expandedBase);
    assertSafeExternalFilePath(absBaseConfig, '--base-config', realRepoDir, forbiddenRoots, { mustExist: true });
  }

  let baselinePath = null;
  let hadBaseline = false;
  if (hasWorkspace) {
    const candidate = path.join(absWorkspace, BASELINE_CONFIG_FILENAME);
    assertSafeExternalFilePath(candidate, BASELINE_CONFIG_FILENAME, realRepoDir, forbiddenRoots);
    hadBaseline = fs.existsSync(candidate);
    if (!hasBaseConfig || hadBaseline) baselinePath = candidate;
  }
  return {
    externalMode: hasWorkspace, absWorkspace, absConfig, absBaseConfig, baselinePath, hadBaseline,
    displayConfig, forbiddenRoots,
  };
}

function loadOverrideConfig(absPath, displayPath, { checkAncestors = false } = {}) {
  const raw = readRegularFileUtf8(absPath, displayPath, { checkAncestors });
  if (raw === null) return null;
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (err) { throw new Error(`${displayPath}: ${err instanceof Error ? err.message : String(err)}`); }
  reqCfg(isObj(parsed), `${displayPath} must be a JSON object`);
  const disallowed = Object.keys(parsed).filter(k => !OVERRIDE_ALLOWED_KEYS.has(k));
  reqCfg(disallowed.length === 0,
    `${displayPath} contains disallowed override key(s): ${disallowed.join(', ')} (only version and receiptPath are permitted)`);
  reqCfg(parsed.version === undefined || parsed.version === 1, `${displayPath}: version must be 1`);
  validateReceiptPathValue(parsed.receiptPath, `${displayPath}: receiptPath`);
  return parsed;
}

export function resolveReceiptSetting({
  repoDir = process.cwd(), configPath = undefined, projectCfg = null,
  cliReceiptPath = undefined, globalConfigPath = undefined, env = process.env,
  workspaceDir = undefined, extCtx = null,
} = {}) {
  const gPath = globalConfigPath !== undefined ? path.resolve(globalConfigPath) : getDefaultGlobalConfigPath(env);
  const globalCfg = loadOverrideConfig(gPath, gPath, { checkAncestors: false });

  let localLoc;
  let absWorkspace = null;
  let forbiddenRoots = null;
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}

  const useExternal = workspaceDir !== undefined || Boolean(extCtx?.externalMode);
  if (useExternal) {
    const ext = extCtx?.externalMode ? extCtx : resolveExternalContext({ realRepoDir, workspaceDir, configPath });
    absWorkspace = ext.absWorkspace;
    forbiddenRoots = ext.forbiddenRoots;
    const localAbs = deriveLocalConfigPath(ext.absConfig);
    assertSafeExternalFilePath(localAbs, localAbs, realRepoDir, forbiddenRoots);
    localLoc = { absConfig: localAbs, displayPath: localAbs };
  } else {
    localLoc = resolveConfigLocation(repoDir, deriveLocalConfigPath(configPath ?? DEFAULT_CONFIG_PATH));
  }
  const localCfg = loadOverrideConfig(localLoc.absConfig, localLoc.displayPath, { checkAncestors: useExternal });

  // RFC 7396 cascade: omitted key inherits, explicit null clears, empty/invalid fails closed.
  let [effective, source] = [null, 'default'];
  if (globalCfg && Object.hasOwn(globalCfg, 'receiptPath')) [effective, source] = [globalCfg.receiptPath, 'global'];
  if (projectCfg && Object.hasOwn(projectCfg, 'receiptPath')) [effective, source] = [projectCfg.receiptPath, 'project'];
  if (localCfg && Object.hasOwn(localCfg, 'receiptPath')) [effective, source] = [localCfg.receiptPath, 'local'];
  if (env && Object.hasOwn(env, RECEIPT_ENV_VAR) && env[RECEIPT_ENV_VAR] !== undefined) {
    const envVal = env[RECEIPT_ENV_VAR];
    reqCfg(typeof envVal === 'string' && envVal.trim() !== '', `${RECEIPT_ENV_VAR} must be a non-empty file path string`);
    validateReceiptPathValue(envVal, RECEIPT_ENV_VAR);
    [effective, source] = [envVal, 'env'];
  }
  if (cliReceiptPath !== undefined) {
    validateReceiptPathValue(cliReceiptPath, '--receipt');
    [effective, source] = [cliReceiptPath, 'cli'];
  }
  let resolvedReceipt = null;
  if (typeof effective === 'string') {
    const expanded = expandHomePath(effective.trim());
    if (absWorkspace) {
      resolvedReceipt = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(absWorkspace, expanded);
      const symHit = findSymlinkInPath(resolvedReceipt);
      reqCfg(!symHit, `receiptPath must not be or traverse a symbolic link: ${symHit}`);
      const typeErr = checkFileTypeIfExists(resolvedReceipt, 'receiptPath', 'file');
      reqCfg(!typeErr, typeErr);
      const contErr = checkExternalPathContainment(resolvedReceipt, 'receiptPath', realRepoDir, { forbiddenRoots });
      reqCfg(!contErr, contErr);
    } else {
      resolvedReceipt = expanded;
    }
  }
  return { receiptPath: resolvedReceipt, source };
}

function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  try { return path.join(fs.realpathSync(cur), ...tail); }
  catch { return abs; }
}

function checkInRepoDisposableFilePath(repoDir, absPath, { insideGitMsg, insideGitDirMsg, trackedMsg, unignoredMsg }) {
  let realRepoDir = path.resolve(repoDir);
  try {
    if (!fs.statSync(realRepoDir).isDirectory()) return null;
    realRepoDir = fs.realpathSync(realRepoDir);
  } catch { return null; }
  const canonical = resolveCanonicalPath(absPath);
  for (const gitMeta of collectGitMetadataRoots(realRepoDir)) {
    if (isSameOrSubpath(gitMeta, canonical) || isSameOrSubpath(gitMeta, absPath)) {
      return insideGitMsg(gitMeta);
    }
  }
  const topRaw = execGit(realRepoDir, ['rev-parse', '--show-toplevel']);
  if (!topRaw) return null;
  let gitTop = topRaw.trim();
  try { gitTop = fs.realpathSync(gitTop); } catch {}
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const rel = path.relative(caseFold ? gitTop.toLowerCase() : gitTop, caseFold ? canonical.toLowerCase() : canonical);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const origRel = path.relative(gitTop, canonical);
  const posixRel = normalizeRelPath(caseFold && (origRel.startsWith('..') || path.isAbsolute(origRel)) ? rel : origRel);
  const relLower = posixRel.toLowerCase();
  if (!posixRel || relLower === '.git' || relLower.startsWith('.git/')) {
    return insideGitDirMsg();
  }
  if (execGit(gitTop, ['ls-files', '--error-unmatch', '--', posixRel]) !== null) {
    return trackedMsg(posixRel);
  }
  if (execGit(gitTop, ['check-ignore', '-q', '--', posixRel]) === null) {
    return unignoredMsg(posixRel);
  }
  return null;
}

export function checkInRepoReceiptPath(repoDir, absReceipt) {
  return checkInRepoDisposableFilePath(repoDir, absReceipt, {
    insideGitMsg: gitMeta => `Refusing to write receipt inside Git metadata (${gitMeta}): ${absReceipt}`,
    insideGitDirMsg: () => `Refusing to write receipt inside .git directory: ${absReceipt}`,
    trackedMsg: posixRel => `Refusing to write receipt to Git-tracked path: ${posixRel}`,
    unignoredMsg: posixRel => `Refusing to write receipt to unignored in-repo path: ${posixRel}. Add it to .gitignore (or .git/info/exclude) or choose a path outside the repository.`,
  });
}

function validateGateEntries(gates, { prefix = '', requireNonEmpty = false } = {}) {
  reqCfg(Array.isArray(gates) && (!requireNonEmpty || gates.length > 0),
    requireNonEmpty ? `${prefix}gates must be a non-empty array` : `${prefix}gates must be an array`);
  const seenIds = new Set();
  for (const g of gates) {
    reqCfg(isObj(g) && typeof g.id === 'string' && g.id.trim() && typeof g.command === 'string' && g.command.trim(),
      prefix ? `${prefix}each gate requires non-empty string id and command` : 'Each gate requires non-empty string id and command');
    reqCfg(!seenIds.has(g.id),
      prefix ? `${prefix}duplicate gate id "${g.id}"` : `Duplicate gate id "${g.id}"`);
    seenIds.add(g.id);
    reqCfg(isOptPosInt(g.budgetMs),
      prefix ? `${prefix}gate "${g.id}" budgetMs must be a positive integer` : `Gate "${g.id}" budgetMs must be a positive integer`);
    reqCfg(isOptBool(g.allowSkipped),
      prefix ? `${prefix}gate "${g.id}" allowSkipped must be a boolean` : `Gate "${g.id}" allowSkipped must be a boolean`);
  }
}

function assertValidConfig(cfg, { rejectUnsupportedKeys = true } = {}) {
  reqCfg(isObj(cfg), 'Config must be a JSON object');
  reqCfg(cfg.version === 1, 'Config version must be 1');
  validateReceiptPathValue(cfg.receiptPath, 'receiptPath');
  if (cfg.gates !== undefined) validateGateEntries(cfg.gates);
  if (rejectUnsupportedKeys) {
    const disallowed = Object.keys(cfg).filter(k => !CONFIG_ALLOWED_KEYS.has(k));
    if (disallowed.length > 0) {
      const err = new Error(
        `Config contains unsupported key(s): ${disallowed.join(', ')} (only version, receiptPath, and gates are permitted)`
      );
      err.unsupportedKeysOnly = true;
      err.parsedConfig = cfg;
      throw err;
    }
  }
  return cfg;
}

function resolveConfigLocation(repoDir, configPath = DEFAULT_CONFIG_PATH) {
  const raw = configPath === undefined ? DEFAULT_CONFIG_PATH : normalizeCliPath(configPath, '--config');
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}
  const absConfig = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(realRepoDir, raw);
  let canonical = absConfig;
  try { canonical = path.join(fs.realpathSync(path.dirname(absConfig)), path.basename(absConfig)); } catch {}
  const rel = path.relative(realRepoDir, canonical);
  const repoRelConfig = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) ? normalizeRelPath(rel) : null;
  return { absConfig, repoRelConfig, displayPath: repoRelConfig ?? raw };
}

function validateExpectedChangeHash(val) {
  if (val === undefined) return null;
  reqCfg(typeof val === 'string' && HASH16_RE.test(val),
    '--expected-change-hash must be exactly 16 lowercase hexadecimal characters');
  return val;
}

function assertValidChangeGatesConfig(cfg, displayPath) {
  reqCfg(isObj(cfg), `${displayPath}: config must be a JSON object`);
  const disallowed = Object.keys(cfg).filter(k => !CHANGE_GATES_ALLOWED_KEYS.has(k));
  reqCfg(disallowed.length === 0,
    `${displayPath}: contains unsupported key(s): ${disallowed.join(', ')} (only version and gates are permitted)`);
  reqCfg(cfg.version === 1, `${displayPath}: version must be 1`);
  validateGateEntries(cfg.gates, { prefix: `${displayPath}: `, requireNonEmpty: true });
  return cfg;
}

function checkInRepoChangeGatesPath(realRepoDir, absPath) {
  return checkInRepoDisposableFilePath(realRepoDir, absPath, {
    insideGitMsg: gitMeta => `--change-gates must not be inside Git metadata (${gitMeta}): ${absPath}`,
    insideGitDirMsg: () => `--change-gates must not be inside .git directory: ${absPath}`,
    trackedMsg: posixRel => `--change-gates must not be a Git-tracked path: ${posixRel}`,
    unignoredMsg: posixRel => `--change-gates must be ignored via .gitignore (or .git/info/exclude), or placed outside the repository: ${posixRel}`,
  });
}

export function collectBaselineConfigPaths(realRepoDir, configPath = DEFAULT_CONFIG_PATH, extCtx = null) {
  const paths = [];
  if (extCtx?.externalMode) {
    if (extCtx.absConfig) {
      paths.push(extCtx.absConfig);
      paths.push(deriveLocalConfigPath(extCtx.absConfig));
    }
    if (extCtx.absBaseConfig) paths.push(extCtx.absBaseConfig);
    if (extCtx.baselinePath) paths.push(extCtx.baselinePath);
    if (extCtx.absWorkspace) paths.push(path.join(extCtx.absWorkspace, BASELINE_CONFIG_FILENAME));
  } else {
    const cfgRel = configPath ?? DEFAULT_CONFIG_PATH;
    paths.push(resolveConfigLocation(realRepoDir, cfgRel).absConfig);
    paths.push(resolveConfigLocation(realRepoDir, deriveLocalConfigPath(cfgRel)).absConfig);
    if (extCtx?.absBaseConfig) paths.push(extCtx.absBaseConfig);
  }
  return [...new Set(paths.filter(Boolean))];
}

export function pathsCollideCanonical(a, b) {
  return Boolean(a && b) && caseFoldPath(resolveCanonicalPath(a)) === caseFoldPath(resolveCanonicalPath(b));
}

export function resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx = null) {
  const expanded = normalizeCliPath(changeGatesPath, '--change-gates');
  return extCtx?.externalMode && !path.isAbsolute(expanded)
    ? path.resolve(extCtx.absWorkspace, expanded)
    : (path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realRepoDir, expanded));
}

export function loadChangeGatesStrict({
  realRepoDir, changeGatesPath = undefined, expectedChangeHash = undefined,
  extCtx = null, baselineAbsPaths = [], receiptAbsPath = null,
} = {}) {
  if (changeGatesPath === undefined) {
    reqCfg(expectedChangeHash === undefined, '--expected-change-hash requires --change-gates');
    return null;
  }
  const expectedHash = validateExpectedChangeHash(expectedChangeHash);
  const absPath = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx);

  if (extCtx?.externalMode) {
    assertSafeExternalFilePath(absPath, '--change-gates', realRepoDir, extCtx.forbiddenRoots, { mustExist: true });
  } else {
    const symHit = findSymlinkInPath(absPath);
    reqCfg(!symHit, `--change-gates must not be or traverse a symbolic link: ${symHit}`);
    const typeErr = checkFileTypeIfExists(absPath, '--change-gates', 'file');
    reqCfg(!typeErr, typeErr);
    reqCfg(fs.existsSync(absPath), `--change-gates does not exist: ${absPath}`);
    const inRepoErr = checkInRepoChangeGatesPath(realRepoDir, absPath);
    reqCfg(!inRepoErr, inRepoErr);
  }

  for (const b of baselineAbsPaths) {
    if (pathsCollideCanonical(absPath, b)) {
      throw new Error(`--change-gates must not collide with baseline config path: ${absPath}`);
    }
  }
  if (receiptAbsPath && pathsCollideCanonical(absPath, receiptAbsPath)) {
    const err = new Error(`--change-gates must not collide with receiptPath: ${absPath}`);
    err.code = 'CHANGE_GATES_RECEIPT_COLLISION';
    throw err;
  }

  const rawBuf = readRegularFileBytes(absPath, '--change-gates', { checkAncestors: true });
  reqCfg(rawBuf !== null, `--change-gates does not exist: ${absPath}`);
  const hash = crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 16);
  let text;
  try { text = UTF8_STRICT.decode(rawBuf); }
  catch { throw new Error(`--change-gates must be valid UTF-8: ${absPath}`); }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (err) { throw new Error(`--change-gates (${absPath}): ${err instanceof Error ? err.message : String(err)}`); }
  assertValidChangeGatesConfig(parsed, absPath);
  if (expectedHash !== null && hash !== expectedHash) {
    const err = new Error(
      `change_gates_hash_mismatch: expected ${expectedHash}, got ${hash} — refresh --expected-change-hash only after human review of updated change gates`
    );
    err.code = 'CHANGE_GATES_HASH_MISMATCH';
    err.actualHash = hash;
    err.expectedHash = expectedHash;
    throw err;
  }
  return { absPath, hash, expectedHash, cfg: parsed };
}

export function loadConfigFileStrict(absPath, displayPath, { required = false, checkAncestors = true } = {}) {
  const raw = readRegularFileUtf8(absPath, displayPath, { checkAncestors });
  if (raw === null) {
    reqCfg(!required, `${displayPath} does not exist`);
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (err) { throw new Error(`${displayPath}: ${err instanceof Error ? err.message : String(err)}`); }
  return assertValidConfig(parsed);
}

export function loadRepoConfig(repoDir, configPath = DEFAULT_CONFIG_PATH, gitRef = null, repoPrefix = '') {
  const { absConfig, repoRelConfig, displayPath } = resolveConfigLocation(repoDir, configPath);
  // A config symlink could redirect gate commands outside the reviewed snapshot.
  if (gitRef && repoRelConfig) {
    reqCfg(!isGitTreeSymlink(repoDir, gitRef, repoRelConfig), `${displayPath} must not be a symbolic link`);
    const raw = showGitFile(repoDir, repoPrefix, gitRef, repoRelConfig);
    return raw === null ? null : assertValidConfig(JSON.parse(raw));
  }
  let realRepoDir = path.resolve(repoDir);
  try { realRepoDir = fs.realpathSync(repoDir); } catch {}
  const canonical = resolveCanonicalPath(absConfig);
  for (const gitMeta of collectGitMetadataRoots(realRepoDir)) {
    reqCfg(!isSameOrSubpath(gitMeta, canonical) && !isSameOrSubpath(gitMeta, absConfig),
      `${displayPath} must not be inside Git metadata (${gitMeta})`);
  }
  return loadConfigFileStrict(absConfig, displayPath, { checkAncestors: false });
}

function getSnapshotDiffArgs(mode, baseCommit) {
  if (mode === 'branch') return [[`${baseCommit}..HEAD`]];
  if (baseCommit) return [['--cached', baseCommit], [baseCommit]];
  return [['--cached'], []];
}

function collectUniqueNameStatus(repoDir, diffArgsList) {
  const merged = new Map();
  for (const args of diffArgsList) {
    const tokens = gitNulTokens(repoDir, ['diff', '--relative', '--name-status', '-M', ...args]);
    for (let i = 0; i < tokens.length; i += 1) {
      const st = tokens[i];
      if (!st) continue;
      const isRen = st.startsWith('R') || st.startsWith('C');
      const [oldPath, newPath] = isRen ? [tokens[i + 1], tokens[i + 2]] : [tokens[i + 1], tokens[i + 1]];
      i += isRen ? 2 : 1;
      if (!oldPath || !newPath) continue;
      const [o, n] = [normalizeRelPath(oldPath), normalizeRelPath(newPath)];
      merged.set(`${st[0]}\0${o}\0${n}`, { status: st[0], oldPath: o, newPath: n });
    }
  }
  return [...merged.values()];
}

function readTargetFile(repoDir, prefix, mode, rel) {
  if (mode === 'branch') {
    if (isGitTreeSymlink(repoDir, 'HEAD', rel)) return { symlink: true, exists: true, content: null };
    const content = showGitFile(repoDir, prefix, 'HEAD', rel);
    return { symlink: false, exists: content !== null, content };
  }
  const abs = path.join(repoDir, rel);
  // Following a replacement link could count assertions in a file outside the worktree.
  if (isSymlink(abs)) return { symlink: true, exists: true, content: null };
  return fs.existsSync(abs) ? { symlink: false, exists: true, content: fs.readFileSync(abs, 'utf8') }
    : { symlink: false, exists: false, content: null };
}

function checkRatchetFile(repoDir, prefix, baseCommit, mode, oldPath, newPath, isTest, isGate, violations) {
  const target = readTargetFile(repoDir, prefix, mode, newPath);
  if (target.symlink) return violations.push(`Protected test/gate file replaced with symlink: ${newPath}`);
  const oldContent = showGitFile(repoDir, prefix, baseCommit, oldPath);
  if (oldContent === null || !target.exists || target.content === null) return;

  const label = oldPath === newPath ? newPath : `${oldPath} -> ${newPath}`;
  const delta = re => [countMatches(oldContent, re), countMatches(target.content, re)];
  const [oldA, newA] = delta(ASSERT_RE);
  if (newA < oldA) violations.push(`Reduced assertion/failure-guard count in ${label} (${oldA} -> ${newA}).`);
  if (isTest || isGate) {
    const [oldS, newS] = delta(SKIP_SOURCE_RE);
    if (newS > oldS) violations.push(`Added skipped/todo test(s) in ${label} (${oldS} -> ${newS}).`);
  }
  if (isGate) {
    const [oldD, newD] = delta(CI_DEMOTION_RE);
    if (newD > oldD) violations.push(`Demoted/softened blocking gate or CI check in ${label} (${oldD} -> ${newD}).`);
    if (/^\.github\/workflows\//i.test(normalizeRelPath(oldPath))) {
      const [oldCi, newCi] = [inspectCiWorkflowYaml(oldContent), inspectCiWorkflowYaml(target.content)];
      if (newCi.yamlError) violations.push(`Invalid YAML in CI workflow ${label}: ${newCi.yamlError}.`);
      for (const t of ['push', 'pull_request', 'pull_request_target']) {
        if (oldCi.triggers.has(t) && !newCi.triggers.has(t)) violations.push(`Removed blocking "${t}" trigger in CI workflow ${label}.`);
      }
      if (newCi.steps < oldCi.steps) violations.push(`Removed blocking CI job/step in ${label} (${oldCi.steps} -> ${newCi.steps}).`);
      for (const j of oldCi.jobs) if (!newCi.jobs.has(j)) violations.push(`Removed blocking CI job "${j}" in ${label}.`);
    } else if (GITLAB_CI_FILE_RE.test(normalizeRelPath(oldPath))) {
      const [oldGl, newGl] = [inspectGitLabCiYaml(oldContent), inspectGitLabCiYaml(target.content)];
      if (newGl.yamlError) violations.push(`Invalid YAML in GitLab CI workflow ${label}: ${newGl.yamlError}.`);
      for (const j of oldGl.jobs) {
        if (!newGl.jobs.has(j)) {
          violations.push(`Removed blocking GitLab CI job "${j}" in ${label}.`);
          continue;
        }
        const prevSteps = oldGl.jobSteps.get(j) ?? 0;
        const nextSteps = newGl.jobSteps.get(j) ?? 0;
        if (nextSteps < prevSteps) {
          violations.push(`Removed blocking GitLab CI script step in job "${j}" of ${label} (${prevSteps} -> ${nextSteps}).`);
        }
      }
    }
  }
}

const isLimitRelaxed = (prev, next) => prev !== undefined && (next === undefined || next > prev);

function diffConfigRatchet(baseCfg, currCfg, displayPath, violations) {
  const push = msg => violations.push(`${displayPath}: ${msg}`);
  const currGates = new Map((currCfg.gates ?? []).map(g => [g.id, g]));
  for (const prev of baseCfg.gates ?? []) {
    const next = currGates.get(prev.id);
    if (!next) { push(`removed gate "${prev.id}".`); continue; }
    if (next.command !== prev.command) {
      push(`modified command for gate "${prev.id}" (${JSON.stringify(prev.command)} -> ${JSON.stringify(next.command)}).`);
    }
    if (isLimitRelaxed(prev.budgetMs, next.budgetMs)) {
      push(`relaxed budgetMs for gate "${prev.id}" (${prev.budgetMs} -> ${next.budgetMs ?? 'unset'}).`);
    }
    if (!prev.allowSkipped && next.allowSkipped === true) {
      push(`enabled allowSkipped for gate "${prev.id}".`);
    }
  }
}

function evaluateRatchetInternal(validation, configPath, humanApproved, cachedCfg = null, extCtx = null) {
  if (!validation.ok) {
    return { detected: false, human_approval_required: false, human_approved: false, violations: [] };
  }
  const { realRepoDir, repoPrefix, mode, baseCommit, baseRef } = validation;
  const externalMode = Boolean(extCtx?.externalMode);
  const loc = externalMode
    ? { absConfig: extCtx.absConfig, repoRelConfig: null, displayPath: extCtx.displayConfig }
    : resolveConfigLocation(realRepoDir, configPath ?? DEFAULT_CONFIG_PATH);
  const { absConfig, repoRelConfig, displayPath } = loc;
  const violations = [];

  const extBaselines = [];
  if (extCtx?.absBaseConfig) {
    const cfg = loadConfigFileStrict(extCtx.absBaseConfig, extCtx.absBaseConfig, { required: true });
    extBaselines.push({ cfg, label: `baseline ${extCtx.absBaseConfig}` });
  }
  if (extCtx?.baselinePath && extCtx.hadBaseline) {
    const cfg = loadConfigFileStrict(extCtx.baselinePath, extCtx.baselinePath, { required: true });
    extBaselines.push({ cfg, label: `baseline ${extCtx.baselinePath}` });
  }

  const compareAgainstBaseline = (baseCfg, baseLabel) => {
    const target = repoRelConfig
      ? readTargetFile(realRepoDir, repoPrefix, mode, repoRelConfig)
      : { symlink: isSymlink(absConfig), exists: fs.existsSync(absConfig) };
    if (target.symlink) violations.push(`Replaced ${displayPath} with a symbolic link.`);
    else if (!target.exists) violations.push(`Deleted ${displayPath} that existed in ${baseLabel}.`);
    else {
      let currCfg = cachedCfg?.cfg ?? cachedCfg?.cfgForRatchet ?? null;
      if (!currCfg && cachedCfg?.cfgError) violations.push(`Corrupted ${displayPath}: ${cachedCfg.cfgError}`);
      else if (!cachedCfg) {
        try {
          currCfg = externalMode
            ? loadConfigFileStrict(absConfig, displayPath)
            : loadRepoConfig(realRepoDir, configPath, mode === 'branch' ? 'HEAD' : null, repoPrefix);
        } catch (err) {
          if (err?.unsupportedKeysOnly) currCfg = err.parsedConfig;
          else violations.push(`Corrupted ${displayPath}: ${err.message}`);
        }
      }
      if (currCfg) diffConfigRatchet(baseCfg, currCfg, displayPath, violations);
    }
  };

  const baseRaw = !externalMode && baseCommit && repoRelConfig
    ? showGitFile(realRepoDir, repoPrefix, baseCommit, repoRelConfig)
    : null;
  let gitBaseCfg = null;
  try { if (baseRaw !== null) gitBaseCfg = assertValidConfig(JSON.parse(baseRaw), { rejectUnsupportedKeys: false }); } catch {}

  for (const b of extBaselines) compareAgainstBaseline(b.cfg, b.label);
  if (gitBaseCfg) compareAgainstBaseline(gitBaseCfg, baseRef);

  const statusList = baseCommit ? collectUniqueNameStatus(realRepoDir, getSnapshotDiffArgs(mode, baseCommit)) : [];
  for (const { status, oldPath, newPath } of statusList) {
    const [oldTest, newTest] = [isTestFilePath(oldPath), isTestFilePath(newPath)];
    const [oldGate, newGate] = [isCriticalGateFile(oldPath), isCriticalGateFile(newPath)];
    if (status === 'D') {
      if (oldTest) violations.push(`Deleted test file: ${oldPath}`);
      else if (oldGate) violations.push(`Deleted critical gate script: ${oldPath}`);
    } else if (status === 'R' && ((oldTest && !newTest) || (oldGate && !newGate))) {
      violations.push(oldTest && !newTest
        ? `Renamed test file out of test patterns: ${oldPath} -> ${newPath}`
        : `Renamed critical gate file out of gate paths: ${oldPath} -> ${newPath}`);
    } else if ('MRT'.includes(status) && (oldTest || newTest || oldGate || newGate)) {
      if (status === 'T') violations.push(`Protected test/gate file replaced with symlink: ${newPath}`);
      else checkRatchetFile(realRepoDir, repoPrefix, baseCommit, mode, oldPath, newPath, oldTest || newTest, oldGate || newGate, violations);
    }
  }
  const detected = violations.length > 0;
  return { detected, human_approval_required: detected, human_approved: detected ? Boolean(humanApproved) : false, violations };
}

export function evaluateMonotonicRatchet(
  repoDir, baseRef = undefined, configPath = undefined,
  { mode = 'uncommitted', humanApproved = false, workspaceDir = undefined, baseConfigPath = undefined } = {}
) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode });
  const extCtx = validation.ok
    ? resolveExternalContext({ realRepoDir: validation.realRepoDir, workspaceDir, configPath, baseConfigPath })
    : null;
  return evaluateRatchetInternal(validation, configPath, humanApproved, null, extCtx);
}

function listUntrackedBuffers(repoDir) {
  const raw = gitBuf(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  const out = [];
  for (let i = 0; i < raw.length;) {
    const end = raw.indexOf(0, i);
    const tok = end < 0 ? raw.subarray(i) : raw.subarray(i, end);
    if (tok.length > 0) out.push(tok);
    if (end < 0) break;
    i = end + 1;
  }
  return out.sort(Buffer.compare);
}

function computeHashInternal(validation) {
  const { realRepoDir, mode, baseCommit, headCommit } = validation;
  const hash = crypto.createHash('sha256');
  if (mode === 'branch') {
    const diff = gitBuf(realRepoDir, ['diff', '--relative', `${baseCommit}..HEAD`]);
    return hash.update(`BRANCH\0${baseCommit}\0${headCommit}\0`).update(diff).digest('hex').slice(0, 16);
  }
  const ref = baseCommit ? [baseCommit] : [];
  const porcelain = gitBuf(realRepoDir, ['status', '--porcelain', '-z', '-uall', '--', '.']);
  const staged = gitBuf(realRepoDir, ['diff', '--relative', '--cached', ...ref]);
  const worktree = gitBuf(realRepoDir, ['diff', '--relative', ...ref]);
  hash.update(`${baseCommit ?? 'UNBORN_HEAD'}\0`).update(porcelain).update('\0').update(staged).update('\0').update(worktree);

  const buf = Buffer.allocUnsafe(65536);
  const rootPrefix = Buffer.from(`${realRepoDir}${path.sep}`, 'utf8');
  for (const relBuf of listUntrackedBuffers(realRepoDir)) {
    const abs = Buffer.concat([rootPrefix, relBuf]);
    const st = fs.lstatSync(abs);
    // NUL terminates each path. L/X/F tags bind link targets and execute access to the digest.
    hash.update('\0UNTRACKED\0').update(relBuf).update('\0');
    if (st.isSymbolicLink()) hash.update('L\0').update(fs.readlinkSync(abs, { encoding: 'buffer' }));
    else if (st.isFile()) {
      let exec = false;
      try { fs.accessSync(abs, fs.constants.X_OK); exec = true; } catch {}
      hash.update(exec ? 'X\0' : 'F\0');
      const fd = fs.openSync(abs, 'r');
      try {
        for (let n = 0; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
          hash.update(n === buf.length ? buf : buf.subarray(0, n));
        }
      } finally { fs.closeSync(fd); }
    } else {
      throw new Error(`unhashable_untracked_entry: ${relBuf.toString('utf8')} is not a regular file or symlink`);
    }
  }
  const subRaw = execGit(realRepoDir, [
    'submodule', '--quiet', 'foreach', '--recursive',
    'printf "SUB %s\\n" "$displaypath" && git status --porcelain -uall . && git diff --cached && git diff',
  ], true, 'buffer');
  return hash.update('\0SUBMODULES\0').update(subRaw).digest('hex').slice(0, 16);
}

// The receipt identifies the verified snapshot by the first 16 hex digits of its SHA-256 digest.
export function computeWorkingTreeHash(repoDir, baseRef = undefined, { mode = 'uncommitted' } = {}) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode });
  if (!validation.ok) throw new Error(validation.error);
  return computeHashInternal(validation);
}

const makeReport = (repoDir, mode, overrides = {}) => ({
  schema: 'trust-gates/diff-check/v2', repo_dir: repoDir, mode, base_ref: null, working_tree_hash: null,
  changed_files: [],
  gate_change: { detected: false, files: [], human_approval_required: false, human_approved: false },
  gate_weakening: { detected: false, human_approval_required: false, human_approved: false, violations: [] },
  ...overrides,
});

export function evaluateRepoGate({
  repoDir = process.cwd(), baseRef = undefined, configPath = undefined,
  mode = 'uncommitted', humanApproved = false,
  globalConfigPath = undefined, env = process.env,
  workspaceDir = undefined, baseConfigPath = undefined,
  changeGatesPath = undefined, expectedChangeHash = undefined,
} = {}) {
  const validation = validateRepoAndBase(repoDir, baseRef, { mode });
  if (!validation.ok) return makeReport(validation.resolvedDir, mode, { error: validation.error });

  const { resolvedDir, realRepoDir, repoPrefix, baseCommit, baseExists } = validation;
  let extCtx = null;
  try {
    extCtx = resolveExternalContext({ realRepoDir, workspaceDir, configPath, baseConfigPath });
    if (mode === 'uncommitted') {
      const bad = [];
      const tokens = gitNulTokens(realRepoDir, ['status', '--porcelain', '-uall', '--', '.']);
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok || tok.length < 3) continue;
        const [x, y] = [tok[0], tok[1]];
        if ('RC'.includes(x) || 'RC'.includes(y)) i += 1;
        if (x !== ' ' && y !== ' ' && !'?!'.includes(x) && !'?!'.includes(y)) {
          bad.push(`${x}${y} ${toRepoRelPath(repoPrefix, tok.slice(3))}`);
        }
      }
      if (bad.length > 0) {
        const hint = 'align staged and working-tree state before verification';
        return makeReport(resolvedDir, mode, {
          ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
          error: `staged_worktree_mismatch: ${hint} (${bad.join(', ')})`,
        });
      }
    }

    let [cfg, cfgError, cfgForRatchet] = [null, undefined, null];
    const displayConfig = extCtx.displayConfig;
    try {
      cfg = extCtx.externalMode
        ? loadConfigFileStrict(extCtx.absConfig, displayConfig)
        : loadRepoConfig(realRepoDir, configPath ?? DEFAULT_CONFIG_PATH, mode === 'branch' ? 'HEAD' : null, repoPrefix);
    } catch (err) {
      cfgError = err instanceof Error ? err.message : String(err);
      if (err?.unsupportedKeysOnly) cfgForRatchet = err.parsedConfig;
    }
    let resolvedReceipt = null;
    try {
      resolvedReceipt = resolveReceiptSetting({
        repoDir: realRepoDir, configPath, projectCfg: cfg, globalConfigPath, env,
        workspaceDir, extCtx,
      }).receiptPath;
    } catch (err) {
      const ovErr = err instanceof Error ? err.message : String(err);
      return makeReport(resolvedDir, mode, {
        ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
        error: ovErr,
      });
    }
    const receiptAbsPath = resolvedReceipt
      ? (path.isAbsolute(resolvedReceipt) ? path.resolve(resolvedReceipt) : path.resolve(realRepoDir, resolvedReceipt))
      : null;

    const diffArgsList = getSnapshotDiffArgs(mode, baseCommit);
    const nameStatus = collectUniqueNameStatus(realRepoDir, diffArgsList);
    const untrackedBufs = mode === 'branch' ? [] : listUntrackedBuffers(realRepoDir);
    const untracked = untrackedBufs.map(b => normalizeRelPath(b.toString('utf8')));
    const allChanged = [...new Set([
      ...nameStatus.flatMap(e => (e.status === 'R' ? [e.oldPath, e.newPath] : [e.newPath])), ...untracked,
    ])].filter(Boolean);

    const repoRelConfig = extCtx.externalMode ? null : resolveConfigLocation(realRepoDir, configPath ?? DEFAULT_CONFIG_PATH).repoRelConfig;
    const gateChanges = allChanged.filter(f => isCriticalGateFile(f) || (repoRelConfig !== null && f === repoRelConfig));
    const gateWeakening = evaluateRatchetInternal(validation, configPath, humanApproved, { cfg, cfgError, cfgForRatchet }, extCtx);
    const gateChange = {
      detected: gateChanges.length > 0,
      files: gateChanges,
      human_approval_required: gateChanges.length > 0,
      human_approved: gateChanges.length > 0 ? Boolean(humanApproved) : false,
    };
    const changeExtras = {};
    if (changeGatesPath !== undefined || expectedChangeHash !== undefined) {
      try {
        const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, configPath, extCtx);
        const cg = loadChangeGatesStrict({
          realRepoDir, changeGatesPath, expectedChangeHash, extCtx, baselineAbsPaths, receiptAbsPath,
        });
        if (cg) {
          changeExtras.change_gates_hash = cg.hash;
          changeExtras.change_gates_count = cg.cfg.gates.length;
          if (cg.expectedHash !== null) changeExtras.expected_change_hash = cg.expectedHash;
        }
      } catch (err) {
        changeExtras.change_gates_error = err instanceof Error ? err.message : String(err);
        if (err?.actualHash) changeExtras.change_gates_hash = err.actualHash;
        if (err?.expectedHash) changeExtras.expected_change_hash = err.expectedHash;
      }
    }
    return makeReport(resolvedDir, mode, {
      ...(extCtx.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
      base_ref: baseExists ? validation.baseRef : null, working_tree_hash: computeHashInternal(validation),
      changed_files: allChanged,
      ...(cfgError ? { config_error: cfgError } : {}),
      ...changeExtras,
      gate_change: gateChange,
      gate_weakening: gateWeakening,
    });
  } catch (err) {
    return makeReport(resolvedDir, mode, {
      ...(extCtx?.externalMode ? { workspace_dir: extCtx.absWorkspace } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const USAGE = `Usage: gate-check.mjs [options]
  --repo <dir> --base <ref> --mode <uncommitted|branch> --branch --config <path>
  --workspace <dir> --base-config <path> --change-gates <path> --expected-change-hash <16-hex>
  --human-approved --no-fail -h|--help
`;

function main() {
  const v = parseCommonCli(USAGE, { 'no-fail': { type: 'boolean', default: false } });
  if (!v) return;
  const report = evaluateRepoGate({
    repoDir: v.repo, baseRef: v.base, configPath: v.config,
    workspaceDir: v.workspace, baseConfigPath: v['base-config'],
    changeGatesPath: v['change-gates'], expectedChangeHash: v['expected-change-hash'],
    mode: v.mode, humanApproved: v['human-approved'],
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.error) process.exitCode = 1;
  else if (report.gate_weakening.detected && !v['human-approved'] && !v['no-fail']) process.exitCode = 2;
  else if (report.config_error || report.change_gates_error) process.exitCode = 1;
}

if (isMainScript(import.meta.url)) main();
