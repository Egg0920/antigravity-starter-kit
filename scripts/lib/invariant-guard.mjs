#!/usr/bin/env node
/**
 * 只讀不變量測試防線守衛（通用零依賴版）
 * - 檢查 worktree、staged（pre-commit）、commit-msg 或提交區間（base..head）是否觸動 tests/invariants/
 * - 一般開發與除錯任務嚴禁修改 tests/invariants/，僅允許附帶 [INVARIANT-UPDATE] 授權標記之規格變更任務修改
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const INVARIANT_DIR_PATTERN = /(?:^|\/)tests\/invariants(?:\/|$)/;
export const INVARIANT_AUTH_TAG = '[INVARIANT-UPDATE]';

export function hasInvariantAuthToken(text) {
  return String(text || '').includes(INVARIANT_AUTH_TAG);
}

function runGitSafe(repoDir, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return '';
  }
}

export function parseNameStatusOutput(raw = '') {
  const entries = [];
  for (const rawLine of String(raw || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+/);
    if (parts.length >= 2) {
      const status = parts[0].trim();
      for (const p of parts.slice(1)) {
        const cleaned = p.trim().replace(/^"(.*)"$/, '$1');
        if (cleaned) entries.push({ status, filePath: cleaned });
      }
      continue;
    }
    const spaceMatch = line.match(/^([AMD?RUC]{1,2})\s+(.+)$/);
    if (spaceMatch) {
      const status = spaceMatch[1];
      const cleaned = spaceMatch[2].trim().replace(/^"(.*)"$/, '$1');
      if (cleaned) entries.push({ status, filePath: cleaned });
    }
  }
  return entries;
}

export function collectInvariantDiffFiles(repoDir, options = {}) {
  const { mode = 'worktree', baseRef = '', headRef = 'HEAD', mockDiffEntries = null } = options;

  let rawEntries = [];
  if (Array.isArray(mockDiffEntries)) {
    rawEntries = mockDiffEntries.map((item) =>
      typeof item === 'string'
        ? { status: 'M', filePath: item }
        : { status: item.status || 'M', filePath: String(item.filePath || '') }
    );
  } else if (mode === 'staged' || mode === 'commit-msg') {
    rawEntries = parseNameStatusOutput(runGitSafe(repoDir, ['diff', '--cached', '--name-status']));
  } else if (mode === 'range' && baseRef) {
    rawEntries = parseNameStatusOutput(runGitSafe(repoDir, ['diff', '--name-status', `${baseRef}..${headRef}`]));
  } else {
    const staged = parseNameStatusOutput(runGitSafe(repoDir, ['diff', '--cached', '--name-status']));
    const unstaged = parseNameStatusOutput(runGitSafe(repoDir, ['diff', '--name-status']));
    const untracked = runGitSafe(repoDir, ['ls-files', '--others', '--exclude-standard'])
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((filePath) => ({ status: '??', filePath }));
    rawEntries = [...staged, ...unstaged, ...untracked];
  }

  const dedup = new Map();
  for (const entry of rawEntries) {
    const normalizedPath = String(entry.filePath || '').replace(/\\/g, '/');
    if (!INVARIANT_DIR_PATTERN.test(normalizedPath)) continue;
    const key = `${entry.status}:${normalizedPath}`;
    if (!dedup.has(key)) dedup.set(key, { status: entry.status, filePath: normalizedPath });
  }
  return [...dedup.values()];
}

export function checkInvariantGuard(options = {}) {
  const {
    repoDir = process.cwd(),
    mode = 'worktree',
    baseRef = '',
    headRef = 'HEAD',
    commitMessage = '',
    msgFile = '',
    env = process.env,
    mockDiffEntries = null,
  } = options;

  const touchedFiles = collectInvariantDiffFiles(repoDir, { mode, baseRef, headRef, mockDiffEntries });
  if (touchedFiles.length === 0) {
    return { ok: true, authorized: true, authSource: 'none_touched', touchedFiles: [], reason: '未觸動 tests/invariants/' };
  }

  if (mode === 'commit-msg') {
    let msgText = String(commitMessage || '');
    if (!msgText && msgFile && fs.existsSync(msgFile)) msgText = fs.readFileSync(msgFile, 'utf8');
    if (hasInvariantAuthToken(msgText)) {
      return { ok: true, authorized: true, authSource: 'commit_message', touchedFiles, reason: `已附帶 ${INVARIANT_AUTH_TAG}` };
    }
    return {
      ok: false,
      authorized: false,
      authSource: null,
      touchedFiles,
      reason: `本次提交修改了 tests/invariants/，但提交訊息缺少 ${INVARIANT_AUTH_TAG}`,
    };
  }

  if (mode === 'range' && baseRef) {
    const rangeMsg = commitMessage || runGitSafe(repoDir, ['log', '--format=%B', `${baseRef}..${headRef}`]);
    if (hasInvariantAuthToken(rangeMsg)) {
      return { ok: true, authorized: true, authSource: 'commit_range_message', touchedFiles, reason: `提交區間含 ${INVARIANT_AUTH_TAG}` };
    }
    return {
      ok: false,
      authorized: false,
      authSource: null,
      touchedFiles,
      reason: `提交區間 ${baseRef}..${headRef} 修改了 tests/invariants/ 且未附帶 ${INVARIANT_AUTH_TAG}`,
    };
  }

  if (hasInvariantAuthToken(commitMessage)) {
    return { ok: true, authorized: true, authSource: 'commit_message', touchedFiles, reason: `已附帶 ${INVARIANT_AUTH_TAG}` };
  }
  if (hasInvariantAuthToken(env?.INVARIANT_UPDATE_AUTH) || hasInvariantAuthToken(env?.COMMIT_MSG)) {
    return { ok: true, authorized: true, authSource: 'env_auth_flag', touchedFiles, reason: `已設定 ${INVARIANT_AUTH_TAG} 環境授權` };
  }

  return {
    ok: false,
    authorized: false,
    authSource: null,
    touchedFiles,
    reason: `一般開發／除錯任務禁止修改 tests/invariants/（規格變更須帶 ${INVARIANT_AUTH_TAG}）`,
  };
}

function parseCliArgs(argv) {
  const opts = { mode: 'worktree', repo: process.cwd(), base: '', head: 'HEAD', msgFile: '', commitMessage: '' };
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) opts.mode = arg.slice('--mode='.length);
    else if (arg.startsWith('--repo=')) opts.repo = path.resolve(arg.slice('--repo='.length));
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length);
    else if (arg.startsWith('--head=')) opts.head = arg.slice('--head='.length);
    else if (arg.startsWith('--msg-file=')) opts.msgFile = arg.slice('--msg-file='.length);
    else if (arg.startsWith('--commit-msg=')) opts.commitMessage = arg.slice('--commit-msg='.length);
  }
  return opts;
}

const isDirectEntry =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = checkInvariantGuard({
    repoDir: opts.repo,
    mode: opts.mode,
    baseRef: opts.base,
    headRef: opts.head,
    msgFile: opts.msgFile,
    commitMessage: opts.commitMessage,
  });
  if (result.ok) process.exit(0);
  console.error(`[invariant-guard] BLOCKED — ${result.reason}`);
  for (const f of result.touchedFiles) console.error(`  - [${f.status}] ${f.filePath}`);
  process.exit(1);
}
