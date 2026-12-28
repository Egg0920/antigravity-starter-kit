#!/usr/bin/env node
/**
 * staging 緩衝層與主幹自動晉升／回滾管線（通用脫敏版，零外部依賴）
 * - 內建跨行程原子排他鎖（PID 存活檢查 + 陳舊鎖自動回收）
 * - 全數綠燈：`git checkout main && git merge --ff-only staging` 並優雅同步 origin
 * - 任一紅燈：安全還原 main..staging（支援多筆累積提交、merge commit `-m 1` 與衝突自動 `--abort`），
 *   維持 main 乾淨不變，並將失敗日誌以跨引擎一致指紋寫入 logs/incident-queue.jsonl
 * - 無論成功或失敗皆安全復位工作區分支，並對 logs/pipeline-gate.log 執行原地容量輪轉與無變更靜默降噪
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkInvariantGuard, INVARIANT_AUTH_TAG } from './lib/invariant-guard.mjs';

const ROOT = process.cwd();
const DEFAULT_QUEUE_PATH = path.join(ROOT, 'logs', 'incident-queue.jsonl');
export const DEFAULT_LOCK_STALE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_BYTES = 512 * 1024;
const REMOTE_SYNC_TIMEOUT_MS = 15_000;

function runGit(repoDir, args, options = {}) {
  const res = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: options.timeoutMs || 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errMsg = res.error ? res.error.message : '';
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: [res.stderr || '', errMsg].filter(Boolean).join('\n').trim(),
  };
}

function branchExists(repoDir, branchName) {
  return runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]).ok;
}

function getCurrentBranch(repoDir) {
  const res = runGit(repoDir, ['symbolic-ref', '--short', 'HEAD']);
  return res.ok ? res.stdout : '';
}

function getBranchHead(repoDir, branchName) {
  const res = runGit(repoDir, ['rev-parse', branchName]);
  return res.ok ? res.stdout : '';
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function rotateLogFileIfNeeded(
  logPath,
  { maxBytes = DEFAULT_LOG_MAX_BYTES, keepBytes = DEFAULT_LOG_KEEP_BYTES } = {}
) {
  if (!logPath || !fs.existsSync(logPath)) {
    return { rotated: false, sizeBefore: 0, sizeAfter: 0 };
  }
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= maxBytes) {
      return { rotated: false, sizeBefore: stat.size, sizeAfter: stat.size };
    }
    const readSize = Math.min(stat.size, Math.max(1024, keepBytes));
    const fd = fs.openSync(logPath, 'r+');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const text = buf.toString('utf8');
      const nl = text.indexOf('\n');
      const tailText = nl !== -1 ? text.slice(nl + 1) : text;
      const notice = `[${new Date().toISOString()}] [pipeline-gate] rotated log (> ${maxBytes}B)\n`;
      const nextBuf = Buffer.from(notice + tailText, 'utf8');
      fs.writeSync(fd, nextBuf, 0, nextBuf.length, 0);
      fs.ftruncateSync(fd, nextBuf.length);
      return { rotated: true, sizeBefore: stat.size, sizeAfter: nextBuf.length };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { rotated: false, sizeBefore: 0, sizeAfter: 0 };
  }
}

export function acquirePipelineLock(
  lockPath,
  { staleTtlMs = DEFAULT_LOCK_STALE_TTL_MS, repoDir = '' } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, createdAt: Date.now(), iso: new Date().toISOString(), repoDir }),
          'utf8'
        );
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        lockPath,
        recoveredStale: attempt > 0,
        release: () => {
          try {
            if (!fs.existsSync(lockPath)) return;
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (!current?.pid || Number(current.pid) === process.pid) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holderPid = null;
      let isStale = false;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          holderPid = Number(parsed?.pid) || null;
        } catch {
          if (ageMs > 5_000) isStale = true;
        }
        if (holderPid && !isPidAlive(holderPid)) isStale = true;
        else if (ageMs > staleTtlMs) isStale = true;
      } catch {
        continue;
      }
      if (isStale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        continue;
      }
      return { acquired: false, lockPath, holderPid, release: () => {} };
    }
  }
  return { acquired: false, lockPath, holderPid: null, release: () => {} };
}

function isMergeCommit(repoDir, sha) {
  const res = runGit(repoDir, ['rev-list', '--parents', '-n', '1', sha]);
  return Boolean(res.ok && res.stdout && res.stdout.split(/\s+/).length > 2);
}

export function revertStagingRangeSafely(repoDir, mainHead, stagingHead, { touchesInvariants = false } = {}) {
  const listRes = runGit(repoDir, ['rev-list', '--first-parent', `${mainHead}..${stagingHead}`]);
  const commits = listRes.ok && listRes.stdout ? listRes.stdout.split(/\r?\n/).filter(Boolean) : [stagingHead];
  const revertEnv = touchesInvariants ? { INVARIANT_UPDATE_AUTH: INVARIANT_AUTH_TAG } : undefined;
  const authSuffix = touchesInvariants ? `\n\n${INVARIANT_AUTH_TAG} (pipeline-gate auto-revert)` : '';

  const abortCleanly = () => {
    runGit(repoDir, ['revert', '--abort']);
    const afterAbort = runGit(repoDir, ['status', '--porcelain']);
    if (afterAbort.ok && afterAbort.stdout.length > 0) {
      runGit(repoDir, ['reset', '--merge', 'HEAD']);
    }
  };

  if (commits.length === 1 && !touchesInvariants) {
    const targetSha = commits[0];
    const args = isMergeCommit(repoDir, targetSha)
      ? ['revert', '--no-edit', '-m', '1', targetSha]
      : ['revert', '--no-edit', targetSha];
    const rev = runGit(repoDir, args, { env: revertEnv });
    if (rev.ok) {
      return { ok: true, status: 'reverted', revertedCommits: commits, revertCommit: getBranchHead(repoDir, 'HEAD'), detail: '' };
    }
    abortCleanly();
    return { ok: false, status: 'revert_conflict', revertedCommits: [], revertCommit: null, detail: rev.stderr || 'git revert conflict' };
  }

  for (const sha of commits) {
    const args = isMergeCommit(repoDir, sha)
      ? ['revert', '--no-commit', '-m', '1', sha]
      : ['revert', '--no-commit', sha];
    const rev = runGit(repoDir, args, { env: revertEnv });
    if (!rev.ok) {
      abortCleanly();
      return { ok: false, status: 'revert_conflict', revertedCommits: [], revertCommit: null, detail: `revert ${sha.slice(0, 7)} conflict: ${rev.stderr}` };
    }
  }

  const shortList = commits.map((c) => c.slice(0, 7)).join(', ');
  const commitMsg =
    commits.length === 1
      ? `Revert "${commits[0].slice(0, 7)}" (pipeline-gate auto-revert)${authSuffix}`
      : `Revert staging batch (${commits.length} commits: ${shortList})${authSuffix}`;
  const commitRes = runGit(repoDir, ['commit', '--no-edit', '-m', commitMsg], { env: revertEnv });
  if (!commitRes.ok) {
    abortCleanly();
    return { ok: false, status: 'revert_conflict', revertedCommits: [], revertCommit: null, detail: commitRes.stderr || commitRes.stdout };
  }

  return { ok: true, status: 'reverted', revertedCommits: commits, revertCommit: getBranchHead(repoDir, 'HEAD'), detail: '' };
}

export function syncOriginBranchesSafely(repoDir, branches, { enabled = true, timeoutMs = REMOTE_SYNC_TIMEOUT_MS } = {}) {
  if (!enabled) return { status: 'disabled', pushed: [], failed: [] };
  const hasOrigin = runGit(repoDir, ['remote', 'get-url', 'origin']);
  if (!hasOrigin.ok || !hasOrigin.stdout) return { status: 'skipped_no_remote', pushed: [], failed: [] };

  const pushed = [];
  const failed = [];
  for (const branch of branches) {
    const res = runGit(repoDir, ['push', 'origin', branch], { timeoutMs });
    if (res.ok) pushed.push(branch);
    else failed.push({ branch, error: (res.stderr || res.stdout || 'push failed').slice(0, 200) });
  }
  return {
    status: failed.length === 0 ? 'synced' : pushed.length > 0 ? 'partial_degraded' : 'degraded',
    pushed,
    failed,
  };
}

function appendDedupFailure(queuePath, { project, failedStep, message, stack, status = 'pending', severity = 'normal' }) {
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  const existing = fs.existsSync(queuePath)
    ? fs
        .readFileSync(queuePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

  const normalizedProject = String(project || 'unknown').trim().toLowerCase();
  const signature = crypto
    .createHash('sha256')
    .update(`${normalizedProject}|PipelineGateError|${failedStep}`)
    .digest('hex')
    .slice(0, 16);
  const nowIso = new Date().toISOString();
  const idx = existing.findIndex((i) => i.signature === signature && i.status !== 'fixed' && i.status !== 'resolved');

  if (idx !== -1) {
    existing[idx] = {
      ...existing[idx],
      count: Number(existing[idx].count || 1) + 1,
      status: status === 'needs_human' ? 'needs_human' : existing[idx].status,
      severity: severity === 'critical' ? 'critical' : existing[idx].severity || 'normal',
      lastSeen: nowIso,
      latestLog: String(stack || '').slice(0, 1500),
    };
  } else {
    existing.push({
      id: `INC-${nowIso.slice(0, 10).replace(/-/g, '')}-${signature.slice(0, 6)}`,
      project,
      signature,
      errorType: severity === 'critical' ? 'PipelineGateRevertConflictError' : 'PipelineGateError',
      severity,
      message,
      latestLog: String(stack || '').slice(0, 1500),
      count: 1,
      retry_count: 0,
      status,
      firstSeen: nowIso,
      lastSeen: nowIso,
      source: 'pipeline-gate',
    });
  }

  const tmp = `${queuePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, existing.map((i) => JSON.stringify(i)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, queuePath);
}

export function resolveDefaultLockPath(repoDir) {
  const hash = crypto.createHash('sha1').update(path.resolve(repoDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `antigravity-pipeline-gate-${hash}.lock`);
}

function listRealDirtyFiles(repoDir, porcelainOutput, lockPath) {
  const lines = String(porcelainOutput || '')
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length === 0) return [];
  const absLock = lockPath ? path.resolve(lockPath) : '';
  const absRepo = path.resolve(repoDir);
  const relLock =
    absLock && absLock.startsWith(`${absRepo}${path.sep}`)
      ? path.relative(absRepo, absLock).replace(/\\/g, '/')
      : '';
  const relLockDir = relLock && relLock.includes('/') ? `${relLock.split('/')[0]}/` : '';

  return lines.filter((line) => {
    const status = line.slice(0, 2);
    const filePart = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
    if (status === '??' && relLock && (filePart === relLock || filePart === relLockDir)) {
      if (filePart === relLock) return false;
      const dirAbs = path.join(absRepo, filePart);
      try {
        const entries = fs.readdirSync(dirAbs);
        if (entries.length === 1 && path.resolve(dirAbs, entries[0]) === absLock) return false;
      } catch {
        // ignore
      }
    }
    return true;
  });
}

export function runPipelineGate(options = {}) {
  const {
    repoDir = ROOT,
    mainBranch = 'main',
    stagingBranch = 'staging',
    project = '',
    checks = null,
    queuePath = DEFAULT_QUEUE_PATH,
    lockPath = resolveDefaultLockPath(repoDir),
    staleLockTtlMs = DEFAULT_LOCK_STALE_TTL_MS,
    dryRun = false,
    syncRemote = true,
  } = options;

  const lock = acquirePipelineLock(lockPath, { staleTtlMs: staleLockTtlMs, repoDir });
  if (!lock.acquired) {
    return {
      ok: true,
      action: 'locked_skipped',
      lockPath,
      lockHolderPid: lock.holderPid,
      message: `已有另一 pipeline-gate 行程執行中 (PID=${lock.holderPid ?? 'unknown'})`,
    };
  }

  let originalBranch = '';
  const restoreBranchIfSafe = () => {
    if (!originalBranch) return null;
    const cur = getCurrentBranch(repoDir);
    if (cur === originalBranch) return originalBranch;
    const unstagedClean = runGit(repoDir, ['diff', '--quiet']).ok;
    const stagedClean = runGit(repoDir, ['diff', '--cached', '--quiet']).ok;
    if (!unstagedClean || !stagedClean || !branchExists(repoDir, originalBranch)) {
      return cur || null;
    }
    const co = runGit(repoDir, ['checkout', originalBranch]);
    return co.ok ? originalBranch : cur || null;
  };

  try {
    const dirty = runGit(repoDir, ['status', '--porcelain']);
    if (!dirty.ok || listRealDirtyFiles(repoDir, dirty.stdout, lockPath).length > 0) {
      return { ok: false, action: 'dirty_worktree', reason: '工作區存在未提交變更，已中止' };
    }

    if (!branchExists(repoDir, mainBranch) || !branchExists(repoDir, stagingBranch)) {
      return { ok: false, action: 'missing_branch', reason: `缺少 ${mainBranch} 或 ${stagingBranch} 分支` };
    }

    originalBranch = getCurrentBranch(repoDir) || mainBranch;
    const mainHead = getBranchHead(repoDir, mainBranch);
    const stagingHead = getBranchHead(repoDir, stagingBranch);
    if (mainHead === stagingHead) {
      return { ok: true, action: 'up_to_date', mainHead, stagingHead, recoveredStaleLock: lock.recoveredStale };
    }

    const coStaging = runGit(repoDir, ['checkout', stagingBranch]);
    if (!coStaging.ok) {
      return { ok: false, action: 'checkout_failed', reason: coStaging.stderr };
    }

    const badCommit = getBranchHead(repoDir, stagingBranch);
    const invGuard = checkInvariantGuard({ repoDir, mode: 'range', baseRef: mainHead, headRef: badCommit });
    const touchedInvariants = Array.isArray(invGuard.touchedFiles) && invGuard.touchedFiles.length > 0;

    let failedStep = null;
    let failedOutput = '';
    if (!invGuard.ok) {
      failedStep = 'invariant-diff-guard';
      failedOutput = `${invGuard.reason}\n${invGuard.touchedFiles.map((f) => `${f.status} ${f.filePath}`).join('\n')}`;
    } else {
      const activeChecks = Array.isArray(checks)
        ? checks
        : [
            { name: 'guardrails', cmd: process.execPath, args: [path.join(repoDir, 'scripts', 'check-guardrails.mjs')] },
            { name: 'verify-layered', cmd: process.execPath, args: [path.join(repoDir, 'scripts', 'verify-layered.mjs')] },
          ].filter((c) => fs.existsSync(c.args[0]));

      for (const step of activeChecks) {
        const res =
          typeof step.run === 'function'
            ? step.run({ repoDir })
            : (() => {
                const sp = spawnSync(step.cmd, step.args || [], { cwd: repoDir, encoding: 'utf8', timeout: 180_000 });
                return { ok: sp.status === 0, output: `${sp.stdout || ''}\n${sp.stderr || ''}`.trim() };
              })();
        if (!res?.ok) {
          failedStep = step.name;
          failedOutput = String(res?.output || '');
          break;
        }
      }
    }

    if (failedStep) {
      let revertCommit = null;
      let revertStatus = 'dry_run_skipped';
      let revertedCommits = [];
      let revertDetail = '';
      let remoteSync = { status: 'skipped_dry_run', pushed: [], failed: [] };

      if (!dryRun) {
        const revOutcome = revertStagingRangeSafely(repoDir, mainHead, badCommit, { touchesInvariants: touchedInvariants });
        revertStatus = revOutcome.status;
        revertCommit = revOutcome.revertCommit;
        revertedCommits = revOutcome.revertedCommits;
        revertDetail = revOutcome.detail;
        if (revOutcome.ok) {
          remoteSync = syncOriginBranchesSafely(repoDir, [stagingBranch], { enabled: syncRemote });
        }
      }

      const isConflict = revertStatus === 'revert_conflict';
      appendDedupFailure(queuePath, {
        project: project || path.basename(repoDir),
        failedStep,
        message: isConflict
          ? `[CRITICAL][NEEDS_HUMAN] [${failedStep}] staging 自動回滾衝突並已中止 (${badCommit.slice(0, 7)})`
          : `[${failedStep}] staging 檢查失敗 (${badCommit.slice(0, 7)})`,
        stack: `${failedOutput}${revertDetail ? `\n[revert_conflict] ${revertDetail}` : ''}`,
        status: isConflict ? 'needs_human' : 'pending',
        severity: isConflict ? 'critical' : 'normal',
      });
      const restoredBranch = restoreBranchIfSafe();
      return {
        ok: false,
        action: revertStatus === 'reverted' ? 'reverted' : revertStatus,
        badCommit,
        revertCommit,
        revertedCommits,
        revertDetail,
        failedStep,
        mainUntouched: getBranchHead(repoDir, mainBranch) === mainHead,
        remoteSync,
        restoredBranch,
      };
    }

    if (dryRun) {
      const restoredBranch = restoreBranchIfSafe();
      return { ok: true, action: 'dry_run_green', stagingHead: badCommit, restoredBranch };
    }

    const coMain = runGit(repoDir, ['checkout', mainBranch]);
    if (!coMain.ok) {
      restoreBranchIfSafe();
      return { ok: false, action: 'checkout_main_failed', reason: coMain.stderr };
    }
    const ff = runGit(repoDir, ['merge', '--ff-only', stagingBranch]);
    if (!ff.ok) {
      restoreBranchIfSafe();
      return { ok: false, action: 'ff_failed', reason: ff.stderr };
    }
    const promotedCommit = getBranchHead(repoDir, mainBranch);
    const remoteSync = syncOriginBranchesSafely(repoDir, [mainBranch, stagingBranch], { enabled: syncRemote });
    const restoredBranch = restoreBranchIfSafe();
    return {
      ok: true,
      action: 'promoted',
      promotedCommit,
      remoteSync,
      restoredBranch,
      recoveredStaleLock: lock.recoveredStale,
    };
  } finally {
    lock.release();
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  const dryRun = process.argv.includes('--dry-run');
  const syncRemote = !process.argv.includes('--no-push');
  const watch = process.argv.includes('--watch');
  const intervalArg = process.argv.find((a) => a.startsWith('--interval='));
  const intervalSec = intervalArg ? Math.max(5, Number(intervalArg.slice('--interval='.length)) || 60) : 60;
  const logFile = path.join(ROOT, 'logs', 'pipeline-gate.log');

  rotateLogFileIfNeeded(logFile);
  if (!watch) {
    const res = runPipelineGate({ dryRun, syncRemote });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else {
    let lastHandled = '';
    const tick = () => {
      rotateLogFileIfNeeded(logFile);
      const m = getBranchHead(ROOT, 'main');
      const s = getBranchHead(ROOT, 'staging');
      if (!s || s === m || s === lastHandled) return;
      const res = runPipelineGate({ dryRun, syncRemote });
      if (res.action !== 'dirty_worktree' && res.action !== 'locked_skipped') {
        lastHandled = getBranchHead(ROOT, 'staging') || s;
      }
      console.log(JSON.stringify(res));
    };
    tick();
    setInterval(tick, intervalSec * 1000);
  }
}
