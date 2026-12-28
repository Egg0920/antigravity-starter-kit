#!/usr/bin/env node
/**
 * staging 緩衝層與主幹自動晉升／回滾管線（通用脫敏版，零外部依賴）
 * - 全數綠燈：`git checkout main && git merge --ff-only staging`
 * - 任一紅燈：`git revert --no-edit <bad_commit>` 還原 staging，不影響 main，並寫入去重異常佇列（logs/incident-queue.jsonl）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkInvariantGuard } from './lib/invariant-guard.mjs';

const ROOT = process.cwd();
const DEFAULT_QUEUE_PATH = path.join(ROOT, 'logs', 'incident-queue.jsonl');

function runGit(repoDir, args) {
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: res.status === 0, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
}

function appendDedupFailure(queuePath, { project, failedStep, message, stack }) {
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

  const signature = crypto
    .createHash('sha256')
    .update(`${project}|PipelineGateError|${failedStep}`)
    .digest('hex')
    .slice(0, 16);
  const nowIso = new Date().toISOString();
  const idx = existing.findIndex((i) => i.signature === signature && i.status !== 'fixed' && i.status !== 'resolved');

  if (idx !== -1) {
    existing[idx] = {
      ...existing[idx],
      count: Number(existing[idx].count || 1) + 1,
      lastSeen: nowIso,
      latestLog: stack.slice(0, 1500),
    };
  } else {
    existing.push({
      id: `INC-${nowIso.slice(0, 10).replace(/-/g, '')}-${signature.slice(0, 6)}`,
      project,
      signature,
      errorType: 'PipelineGateError',
      message,
      latestLog: stack.slice(0, 1500),
      count: 1,
      retry_count: 0,
      status: 'pending',
      firstSeen: nowIso,
      lastSeen: nowIso,
      source: 'pipeline-gate',
    });
  }

  const tmp = `${queuePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, existing.map((i) => JSON.stringify(i)).join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, queuePath);
}

export function runPipelineGate(options = {}) {
  const {
    repoDir = ROOT,
    mainBranch = 'main',
    stagingBranch = 'staging',
    project = '',
    checks = null,
    queuePath = DEFAULT_QUEUE_PATH,
    dryRun = false,
  } = options;

  const dirty = runGit(repoDir, ['status', '--porcelain']);
  if (!dirty.ok || dirty.stdout.length > 0) {
    return { ok: false, action: 'dirty_worktree', reason: '工作區存在未提交變更，已中止' };
  }

  const mainHead = runGit(repoDir, ['rev-parse', mainBranch]).stdout;
  const stagingHead = runGit(repoDir, ['rev-parse', stagingBranch]).stdout;
  if (!mainHead || !stagingHead) {
    return { ok: false, action: 'missing_branch', reason: `缺少 ${mainBranch} 或 ${stagingBranch} 分支` };
  }
  if (mainHead === stagingHead) {
    return { ok: true, action: 'up_to_date', mainHead, stagingHead };
  }

  runGit(repoDir, ['checkout', stagingBranch]);
  const badCommit = runGit(repoDir, ['rev-parse', stagingBranch]).stdout;

  const invGuard = checkInvariantGuard({ repoDir, mode: 'range', baseRef: mainHead, headRef: badCommit });
  if (!invGuard.ok) {
    if (!dryRun) runGit(repoDir, ['revert', '--no-edit', badCommit]);
    appendDedupFailure(queuePath, {
      project: project || path.basename(repoDir),
      failedStep: 'invariant-diff-guard',
      message: invGuard.reason,
      stack: invGuard.touchedFiles.map((f) => `${f.status} ${f.filePath}`).join('\n'),
    });
    return { ok: false, action: 'reverted', badCommit, reason: invGuard.reason };
  }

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
      let revertCommit = null;
      if (!dryRun) {
        const rev = runGit(repoDir, ['revert', '--no-edit', badCommit]);
        if (rev.ok) revertCommit = runGit(repoDir, ['rev-parse', stagingBranch]).stdout;
        else runGit(repoDir, ['revert', '--abort']);
      }
      appendDedupFailure(queuePath, {
        project: project || path.basename(repoDir),
        failedStep: step.name,
        message: `[${step.name}] staging 檢查失敗 (${badCommit.slice(0, 7)})`,
        stack: String(res?.output || ''),
      });
      return { ok: false, action: 'reverted', badCommit, revertCommit, failedStep: step.name };
    }
  }

  if (dryRun) return { ok: true, action: 'dry_run_green', stagingHead: badCommit };

  runGit(repoDir, ['checkout', mainBranch]);
  const ff = runGit(repoDir, ['merge', '--ff-only', stagingBranch]);
  if (!ff.ok) return { ok: false, action: 'ff_failed', reason: ff.stderr };
  return { ok: true, action: 'promoted', promotedCommit: runGit(repoDir, ['rev-parse', mainBranch]).stdout };
}

const isDirectEntry =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  const dryRun = process.argv.includes('--dry-run');
  const res = runPipelineGate({ dryRun });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}
