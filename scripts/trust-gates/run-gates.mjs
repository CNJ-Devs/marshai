#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BASELINE_CONFIG_FILENAME, DEFAULT_CONFIG_PATH, checkExternalPathContainment, checkFileTypeIfExists,
  checkInRepoReceiptPath, collectBaselineConfigPaths, evaluateRepoGate, expandHomePath, findSymlinkInPath,
  isMainScript, loadChangeGatesStrict, loadConfigFileStrict, loadRepoConfig, normalizeCliPath, parseCommonCli,
  pathsCollideCanonical, resolveChangeGatesAbsPath, resolveExternalContext, resolveReceiptSetting,
  validateReceiptPathValue, validateRepoAndBase,
} from './gate-check.mjs';

const SKIP_WORDS = '(?:skipped|skips|todo|xfailed|xpassed|ignored)';
const SKIPPED_OUTPUT_PATTERNS = Object.freeze([
  new RegExp(`(?:^|\\n)[ \\t]*(?:#|ℹ|\\*)[ \\t]*${SKIP_WORDS}[ \\t]+[1-9]\\d*\\b`, 'im'),
  new RegExp(`^[ \\t]*(?:Tests?:?|Test Files?:?|test result:|=+)[ \\t][^\\n]*\\b[1-9]\\d*[ \\t]+${SKIP_WORDS}\\b`, 'im'),
  new RegExp(`^[ \\t]*(?:\\d+[ \\t]+(?:passed|failed|failures?|errors?|runs?|assertions?|${SKIP_WORDS})[ \\t]*[,;|][ \\t]*)*` +
    `[1-9]\\d*[ \\t]+${SKIP_WORDS}(?:[ \\t]*(?:[,;|(]|in[ \\t]+\\d|$))`, 'im'),
  new RegExp(`\\b${SKIP_WORDS}[ \\t]*(?:=|:)[ \\t]*['"]?[1-9]\\d*['"]?`, 'i'),
  /^[ \t]*(?:(?:not[ \t]+)?ok(?:[ \t]+\d+)?(?:[ \t]|$)|1\.\.0\b)[^\n]*#[ \t]*(?:SKIP|TODO)\b/im,
  /\bTests run:[^\n]*\bSkipped:[ \t]*[1-9]\d*\b/i, /<skipped\b[^>]*>/i, /^---\s+SKIP:/m,
]);

function hasSkippedTestsOutput(stdout = '', stderr = '') {
  // Colorized reporters can insert ANSI escapes inside skip summaries.
  const combined = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  return SKIPPED_OUTPUT_PATTERNS.some(re => re.test(combined));
}

function seedExternalBaseline(extCtx, realRepoDir, cfg) {
  const { absWorkspace, baselinePath, hadBaseline, forbiddenRoots } = extCtx;
  if (!baselinePath || !cfg || hadBaseline) return { seeded: false, error: null };
  const symDir = findSymlinkInPath(absWorkspace);
  if (symDir) return { seeded: false, error: `--workspace must not be or traverse a symbolic link: ${symDir}` };
  const contErr = checkExternalPathContainment(baselinePath, BASELINE_CONFIG_FILENAME, realRepoDir, { forbiddenRoots });
  if (contErr) return { seeded: false, error: contErr };
  try {
    fs.mkdirSync(absWorkspace, { recursive: true });
    const symPost = findSymlinkInPath(baselinePath);
    if (symPost) return { seeded: false, error: `${BASELINE_CONFIG_FILENAME} must not be or traverse a symbolic link: ${symPost}` };
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(baselinePath, flags, 0o644);
    try { fs.writeFileSync(fd, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8'); }
    finally { fs.closeSync(fd); }
    return { seeded: true, error: null };
  } catch (err) {
    if (err?.code === 'EEXIST') return { seeded: false, error: `${BASELINE_CONFIG_FILENAME} already exists; refusing to overwrite` };
    return { seeded: false, error: `Failed to initialize ${BASELINE_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function finalizeReceipt(receiptPath, resolvedDir, fields, streamLogs = false, { externalMode = false, realRepoDir = null } = {}) {
  const receipt = {
    schema: 'trust-gates/receipt/v2', overall_status: 'failed', verified_at: new Date().toISOString(),
    node_version: process.version, repo_dir: resolvedDir, over_budget_gates: [],
    prune_recommended: false, gate_proposals: [], gates: [], ...fields,
  };
  receipt.prune_recommended = receipt.over_budget_gates.length > 0;
  if (!receiptPath) return receipt;
  let dirOk = false;
  try { dirOk = fs.statSync(resolvedDir).isDirectory(); } catch {}
  if (!dirOk && !path.isAbsolute(receiptPath)) return receipt;

  const absReceipt = path.isAbsolute(receiptPath) ? path.resolve(receiptPath) : path.resolve(resolvedDir, receiptPath);
  const failWrite = (msg) => {
    receipt.overall_status = 'failed';
    receipt.error = receipt.error ? `${receipt.error}; ${msg}` : msg;
    if (streamLogs) process.stderr.write(`[trust-gates] ${msg}\n`);
  };
  if (/[\\/]$/.test(receiptPath)) {
    failWrite(`Refusing to write receipt to directory path: ${absReceipt}`);
    return receipt;
  }
  const typeErr = checkFileTypeIfExists(absReceipt, 'receiptPath', 'file');
  if (typeErr) {
    failWrite(typeErr);
    return receipt;
  }
  const guardSym = () => {
    const hit = findSymlinkInPath(absReceipt);
    if (!hit) return false;
    failWrite(`Refusing to write receipt through symbolic link: ${hit}`);
    return true;
  };
  if (guardSym()) return receipt;
  const repoErr = externalMode
    ? checkExternalPathContainment(absReceipt, 'receiptPath', realRepoDir ?? resolvedDir)
    : checkInRepoReceiptPath(resolvedDir, absReceipt);
  if (repoErr) {
    failWrite(repoErr);
    return receipt;
  }
  try {
    fs.mkdirSync(path.dirname(absReceipt), { recursive: true });
    if (!guardSym()) {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      const fd = fs.openSync(absReceipt, flags, 0o666);
      try {
        if (!fs.fstatSync(fd).isFile()) {
          failWrite(`Refusing to write receipt to non-regular file: ${absReceipt}`);
          return receipt;
        }
        fs.ftruncateSync(fd, 0);
        fs.writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
      } finally { fs.closeSync(fd); }
    }
  } catch (err) {
    failWrite(`Failed to write receipt to ${absReceipt}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return receipt;
}

function executeGateList(declaredList, { realRepoDir, streamLogsToStderr, trackOverBudget = true, labelPrefix = '' }) {
  const emitErr = msg => streamLogsToStderr && process.stderr.write(`${msg}\n`);
  const [results, overBudget] = [[], []];
  let failed = false;
  for (let i = 0; i < declaredList.length; i += 1) {
    const gate = declaredList[i];
    emitErr(`\n=== [trust-gates] Running ${labelPrefix}${gate.id}: ${gate.command} ===`);
    const t0 = Date.now();
    // Configured gates can use shell pipelines and command chains.
    const proc = spawnSync(gate.command, {
      cwd: realRepoDir, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    const duration_ms = Date.now() - t0;
    // Forward both child streams to stderr to keep stdout a single JSON receipt.
    if (streamLogsToStderr) {
      if (proc.stdout) process.stderr.write(proc.stdout);
      if (proc.stderr) process.stderr.write(proc.stderr);
      if (proc.error) emitErr(`[trust-gates] Gate "${labelPrefix}${gate.id}" spawn error: ${proc.error.message}`);
      if (proc.signal) emitErr(`[trust-gates] Gate "${labelPrefix}${gate.id}" terminated by signal: ${proc.signal}`);
    }

    const rawOk = !proc.error && !proc.signal && proc.status === 0;
    const skipped = rawOk && !gate.allowSkipped && hasSkippedTestsOutput(proc.stdout, proc.stderr);
    const passed = rawOk && !skipped;
    const withinBudget = gate.budgetMs === undefined || duration_ms <= gate.budgetMs;
    if (trackOverBudget && !withinBudget) overBudget.push(gate.id);

    results.push({
      id: gate.id, status: passed ? 'passed' : 'failed', duration_ms, exit_code: proc.status,
      ...(gate.budgetMs !== undefined ? { budget_ms: gate.budgetMs, within_budget: withinBudget } : {}),
      ...(skipped ? { fake_green_reason: 'skipped_tests_detected' } : {}),
      ...(proc.signal ? { signal: proc.signal } : {}), ...(proc.error ? { error: proc.error.message } : {}),
    });
    if (!passed) {
      failed = true;
      for (const rem of declaredList.slice(i + 1)) {
        results.push({ id: rem.id, status: 'skipped', duration_ms: 0, ...(rem.budgetMs !== undefined ? { budget_ms: rem.budgetMs } : {}) });
      }
      break;
    }
  }
  return { results, overBudget, failed };
}

export function runTrustGates({
  repoDir = process.cwd(), baseRef = undefined, configPath = undefined, mode = 'uncommitted',
  humanApproved = false, receiptPath = undefined, allowEmptyGates = false, streamLogsToStderr = true,
  globalConfigPath = undefined, env = process.env, workspaceDir = undefined, baseConfigPath = undefined,
  changeGatesPath = undefined, expectedChangeHash = undefined,
} = {}) {
  const emitErr = msg => streamLogsToStderr && process.stderr.write(`${msg}\n`);
  const pre = evaluateRepoGate({
    repoDir, baseRef, configPath, mode, humanApproved, globalConfigPath, env,
    workspaceDir, baseConfigPath, changeGatesPath, expectedChangeHash,
  });
  let effectiveReceipt = null;
  const externalMode = workspaceDir !== undefined;
  const wsField = pre.workspace_dir ? { workspace_dir: pre.workspace_dir } : {};
  let cachedRealRepoDir = null;
  const abort = (msg, extra, outPath = effectiveReceipt) => {
    emitErr(msg);
    return finalizeReceipt(outPath, pre.repo_dir, {
      ...wsField, mode, base_ref: null, working_tree_hash: null,
      gate_change: pre.gate_change, gate_weakening: pre.gate_weakening, ...extra,
    }, streamLogsToStderr, { externalMode, realRepoDir: cachedRealRepoDir });
  };
  if (pre.error) {
    let explicit = null;
    let combinedErr = pre.error;
    if (receiptPath !== undefined) {
      try {
        validateReceiptPathValue(receiptPath, '--receipt');
        const expanded = typeof receiptPath === 'string' ? expandHomePath(receiptPath.trim()) : null;
        if (expanded && externalMode) {
          // Only write an error receipt if it is absolute and strictly outside the target repo (never into a rejected workspace).
          if (path.isAbsolute(expanded)) {
            const rv = validateRepoAndBase(repoDir, baseRef, { mode });
            const absR = path.resolve(expanded);
            if (
              rv.ok && !findSymlinkInPath(absR)
              && !checkFileTypeIfExists(absR, '--receipt', 'file')
              && !checkExternalPathContainment(absR, '--receipt', rv.realRepoDir)
            ) {
              cachedRealRepoDir = rv.realRepoDir;
              explicit = absR;
            }
          }
        } else {
          explicit = expanded;
        }
      } catch (err) {
        combinedErr = `${combinedErr}; ${err instanceof Error ? err.message : String(err)}`;
      }
      if (explicit && changeGatesPath !== undefined) {
        try {
          const absExplicit = path.isAbsolute(explicit) ? path.resolve(explicit) : path.resolve(pre.repo_dir, explicit);
          let cgExtCtx = null;
          if (externalMode) {
            const wsAbs = pre.workspace_dir
              ?? path.resolve(normalizeCliPath(workspaceDir, '--workspace', { allowTrailingSlash: true }));
            cgExtCtx = { externalMode: true, absWorkspace: wsAbs };
          }
          const cgCand = resolveChangeGatesAbsPath(cachedRealRepoDir ?? pre.repo_dir, changeGatesPath, cgExtCtx);
          if (pathsCollideCanonical(absExplicit, cgCand)) {
            explicit = null;
            combinedErr = `${combinedErr}; --receipt must not collide with --change-gates`;
          }
        } catch {
          // Fail closed on receipt write if candidate paths cannot be normalized safely.
          explicit = null;
        }
      }
    }
    return abort(`[trust-gates] ${combinedErr}`, { error: combinedErr }, explicit);
  }
  const { resolvedDir, realRepoDir, repoPrefix } = validateRepoAndBase(repoDir, baseRef, { mode });
  cachedRealRepoDir = realRepoDir;
  let extCtx;
  try {
    extCtx = resolveExternalContext({ realRepoDir, workspaceDir, configPath, baseConfigPath });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return abort(`[trust-gates] ${msg}`, { error: msg }, null);
  }
  const displayConfig = extCtx.displayConfig;
  let [cfg, config_error] = [null, undefined];
  try {
    cfg = extCtx.externalMode
      ? loadConfigFileStrict(extCtx.absConfig, displayConfig)
      : loadRepoConfig(realRepoDir, configPath ?? DEFAULT_CONFIG_PATH, mode === 'branch' ? 'HEAD' : null, repoPrefix);
  } catch (err) {
    config_error = err instanceof Error ? err.message : String(err);
    emitErr(`[trust-gates] Config error: ${config_error}`);
  }
  try {
    effectiveReceipt = resolveReceiptSetting({
      repoDir: realRepoDir, configPath, projectCfg: cfg, cliReceiptPath: receiptPath, globalConfigPath, env,
      workspaceDir, extCtx,
    }).receiptPath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return abort(`[trust-gates] Config error: ${msg}`, { error: msg }, null);
  }
  const absReceipt = effectiveReceipt
    ? (path.isAbsolute(effectiveReceipt) ? path.resolve(effectiveReceipt) : path.resolve(resolvedDir, effectiveReceipt))
    : null;
  let receiptCgCollisionErr = null;
  if (absReceipt && changeGatesPath !== undefined) {
    try {
      const cgAbsGuard = resolveChangeGatesAbsPath(realRepoDir, changeGatesPath, extCtx);
      if (pathsCollideCanonical(absReceipt, cgAbsGuard)) {
        effectiveReceipt = null;
        receiptCgCollisionErr = `--change-gates must not collide with receiptPath: ${cgAbsGuard}`;
      }
    } catch {
      // Fail closed on receipt write if --change-gates cannot be normalized safely.
      effectiveReceipt = null;
    }
  }
  if ((pre.gate_weakening.detected || pre.gate_change.human_approval_required) && !humanApproved) {
    const blocked_reason = `gate_${pre.gate_weakening.detected ? 'weakening' : 'change'} detected without explicit human authorization (--human-approved)`;
    const cgErrParts = [pre.change_gates_error, receiptCgCollisionErr].filter(Boolean);
    const cgErr = cgErrParts.length > 0 ? [...new Set(cgErrParts)].join('; ') : null;
    return abort(`[trust-gates] Blocked before executing gates: ${blocked_reason}`, {
      base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, blocked_reason,
      ...(pre.config_error ? { config_error: pre.config_error } : {}),
      ...(cgErr ? { change_gates_error: cgErr } : {}),
      ...(pre.change_gates_hash ? { change_gates_hash: pre.change_gates_hash } : {}),
      ...(pre.expected_change_hash ? { expected_change_hash: pre.expected_change_hash } : {}),
    });
  }

  let changeGates = null;
  const baselineAbsPaths = collectBaselineConfigPaths(realRepoDir, configPath, extCtx);
  if (changeGatesPath !== undefined || expectedChangeHash !== undefined) {
    try {
      changeGates = loadChangeGatesStrict({
        realRepoDir, changeGatesPath, expectedChangeHash, extCtx, baselineAbsPaths, receiptAbsPath: absReceipt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return abort(`[trust-gates] ${msg}`, {
        base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: msg,
        ...(err?.actualHash ? { change_gates_hash: err.actualHash } : {}),
        ...(err?.expectedHash ? { expected_change_hash: err.expectedHash } : {}),
      });
    }
  }

  const declared = cfg?.gates ?? [];
  const hasExplicitEmptyGates = cfg !== null && Array.isArray(cfg.gates) && cfg.gates.length === 0;
  let failed = Boolean(config_error);
  if (!failed && declared.length === 0 && !hasExplicitEmptyGates && !allowEmptyGates) {
    failed = true;
    const where = extCtx.externalMode ? extCtx.absWorkspace : resolvedDir;
    config_error = cfg === null
      ? `No ${extCtx.externalMode ? path.basename(extCtx.absConfig) : displayConfig} found in ${where}. Run bootstrap or pass --allow-empty-gates.`
      : `No gates field declared in ${displayConfig}. Declare "gates": [] for Day-0 empty repos, add gate commands, or pass --allow-empty-gates.`;
    emitErr(`[trust-gates] ${config_error}`);
  }
  const emptyGates = !failed && declared.length === 0;
  if (emptyGates) {
    emitErr(`[trust-gates] Note: 0 command gates declared${cfg ? ` in ${displayConfig}` : ''}; verified pre-flight and monotonic ratchet only.`);
  }

  // Lock the external baseline on first valid non-weakening run (never overwrites an existing baseline).
  if (!failed && extCtx.externalMode && extCtx.baselinePath && cfg !== null && !pre.gate_weakening.detected) {
    const seed = seedExternalBaseline(extCtx, realRepoDir, cfg);
    if (seed.error) {
      return abort(`[trust-gates] ${seed.error}`, {
        base_ref: pre.base_ref, working_tree_hash: pre.working_tree_hash, error: seed.error,
      });
    }
  }

  let [gates, overBudgetGates] = [[], []];
  if (!failed && declared.length > 0) {
    const baseRun = executeGateList(declared, { realRepoDir, streamLogsToStderr, trackOverBudget: true });
    gates = baseRun.results;
    overBudgetGates = baseRun.overBudget;
    if (baseRun.failed) failed = true;
  }

  let changeGateResults = null;
  if (changeGates !== null) {
    if (!failed) {
      const cgRun = executeGateList(changeGates.cfg.gates, {
        realRepoDir, streamLogsToStderr, trackOverBudget: false, labelPrefix: '[change] ',
      });
      changeGateResults = cgRun.results;
      if (cgRun.failed) failed = true;
    } else {
      changeGateResults = changeGates.cfg.gates.map(rem => ({
        id: rem.id, status: 'skipped', duration_ms: 0,
        ...(rem.budgetMs !== undefined ? { budget_ms: rem.budgetMs } : {}),
      }));
    }
  }

  // A gate can modify its own checks while running. Verify the final tree before issuing the receipt.
  const post = evaluateRepoGate({
    repoDir: resolvedDir, baseRef, configPath, mode, humanApproved, globalConfigPath, env,
    workspaceDir, baseConfigPath,
  });
  let postError = post.error ?? null;
  if (changeGates !== null) {
    try {
      loadChangeGatesStrict({
        realRepoDir, changeGatesPath, expectedChangeHash: changeGates.hash, extCtx, baselineAbsPaths, receiptAbsPath: absReceipt,
      });
    } catch (err) {
      const mutMsg = `change_gates_mutated_during_run: ${err instanceof Error ? err.message : String(err)}`;
      postError = postError ? `${postError}; ${mutMsg}` : mutMsg;
      failed = true;
    }
  }
  if (post.error || post.config_error || (!humanApproved && (post.gate_weakening.detected || post.gate_change.human_approval_required))) {
    failed = true;
  }
  return finalizeReceipt(effectiveReceipt, resolvedDir, {
    ...wsField, overall_status: failed ? 'failed' : 'passed', mode,
    base_ref: post.base_ref, working_tree_hash: post.working_tree_hash,
    ...(postError ? { error: postError } : {}), ...(config_error ? { config_error } : (post.config_error ? { config_error: post.config_error } : {})),
    ...(emptyGates ? { empty_gates: true } : {}),
    over_budget_gates: overBudgetGates, gate_change: post.gate_change,
    gate_weakening: post.gate_weakening, gates,
    ...(changeGates !== null ? {
      change_gates_hash: changeGates.hash,
      ...(changeGates.expectedHash !== null ? { expected_change_hash: changeGates.expectedHash } : {}),
      change_gates: changeGateResults,
    } : {}),
  }, streamLogsToStderr, { externalMode, realRepoDir });
}

const USAGE = `Usage: run-gates.mjs [options]
  --repo <dir> --base <ref> --mode <uncommitted|branch> --branch --config <path>
  --workspace <dir> --base-config <path> --change-gates <path> --expected-change-hash <16-hex>
  --receipt <path> --human-approved --allow-empty-gates --quiet -h|--help
`;

function main() {
  const v = parseCommonCli(USAGE, {
    receipt: { type: 'string' }, 'allow-empty-gates': { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
  });
  if (!v) return;
  const receipt = runTrustGates({
    repoDir: v.repo, baseRef: v.base, configPath: v.config, mode: v.mode, receiptPath: v.receipt,
    workspaceDir: v.workspace, baseConfigPath: v['base-config'],
    changeGatesPath: v['change-gates'], expectedChangeHash: v['expected-change-hash'],
    humanApproved: v['human-approved'],
    allowEmptyGates: v['allow-empty-gates'], streamLogsToStderr: !v.quiet,
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.overall_status !== 'passed') {
    process.exitCode = (receipt.gate_weakening.detected && !receipt.gate_weakening.human_approved && !receipt.error) ? 2 : 1;
  }
}

if (isMainScript(import.meta.url)) main();
