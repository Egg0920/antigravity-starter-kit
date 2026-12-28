/**
 * 通用脫敏版流水線與不變量守衛邊界回歸測試（零外部依賴）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  acquirePipelineLock,
  rotateLogFileIfNeeded,
  runPipelineGate,
} from '../../scripts/pipeline-gate.mjs';
import { INVARIANT_AUTH_TAG } from '../../scripts/lib/invariant-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(__dirname, '..', '..');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starter-kit-gate-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'ci@example.local']);
  git(dir, ['config', 'user.name', 'Starter Kit CI']);

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'invariants'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'tests', 'invariants', 'core.test.mjs'),
    'import assert from "node:assert/strict"; assert.equal(1 + 1, 2);\n',
    'utf8'
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', `chore: init ${INVARIANT_AUTH_TAG}`]);
  git(dir, ['branch', 'staging']);
  return dir;
}

test('併發原子排他鎖衝突防護與死行程陳舊鎖自動回收', () => {
  const repoDir = createTempRepo();
  const lockPath = path.join(repoDir, 'logs', '.pipeline-gate.lock');
  const queuePath = path.join(repoDir, 'logs', 'incident-queue.jsonl');
  try {
    git(repoDir, ['checkout', 'staging']);
    fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const ok = 2;\n', 'utf8');
    git(repoDir, ['add', 'src/index.js']);
    git(repoDir, ['commit', '-m', 'feat: bump']);

    const held = acquirePipelineLock(lockPath, { repoDir });
    assert.equal(held.acquired, true);
    try {
      const skip = runPipelineGate({
        repoDir,
        lockPath,
        queuePath,
        syncRemote: false,
        checks: [{ name: 'ok', run: () => ({ ok: true }) }],
      });
      assert.equal(skip.action, 'locked_skipped');
    } finally {
      held.release();
    }

    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 1000 }), 'utf8');
    const res = runPipelineGate({
      repoDir,
      lockPath,
      queuePath,
      syncRemote: false,
      checks: [{ name: 'ok', run: () => ({ ok: true }) }],
    });
    assert.equal(res.action, 'promoted');
    assert.equal(res.recoveredStaleLock, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('--no-verify 繞過偷改不變量並試圖漂白仍被攔截且安全自動還原（含 .githooks）', () => {
  const repoDir = createTempRepo();
  const queuePath = path.join(repoDir, 'logs', 'incident-queue.jsonl');
  try {
    fs.mkdirSync(path.join(repoDir, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.githooks'), { recursive: true });
    fs.copyFileSync(
      path.join(KIT_ROOT, 'scripts', 'lib', 'invariant-guard.mjs'),
      path.join(repoDir, 'scripts', 'lib', 'invariant-guard.mjs')
    );
    for (const hook of ['pre-commit', 'commit-msg']) {
      const dst = path.join(repoDir, '.githooks', hook);
      fs.copyFileSync(path.join(KIT_ROOT, '.githooks', hook), dst);
      fs.chmodSync(dst, 0o755);
    }
    git(repoDir, ['config', 'core.hooksPath', '.githooks']);
    git(repoDir, ['add', 'scripts/lib/invariant-guard.mjs', '.githooks']);
    git(repoDir, ['commit', '-m', 'chore: install hooks in test repo']);
    git(repoDir, ['branch', '-f', 'staging', 'main']);

    const origInv = fs.readFileSync(path.join(repoDir, 'tests', 'invariants', 'core.test.mjs'), 'utf8');
    git(repoDir, ['checkout', 'staging']);
    fs.writeFileSync(path.join(repoDir, 'tests', 'invariants', 'core.test.mjs'), '// tampered\n', 'utf8');
    git(repoDir, ['add', 'tests/invariants/core.test.mjs']);
    git(repoDir, ['commit', '--no-verify', '-m', 'fix: sneak past hook']);

    fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const ok = 3;\n', 'utf8');
    git(repoDir, ['add', 'src/index.js']);
    git(repoDir, ['commit', '--no-verify', '-m', `docs: launder ${INVARIANT_AUTH_TAG}`]);

    const res = runPipelineGate({
      repoDir,
      queuePath,
      syncRemote: false,
      checks: [{ name: 'ok', run: () => ({ ok: true }) }],
    });
    assert.equal(res.ok, false);
    assert.equal(res.failedStep, 'invariant-diff-guard');
    assert.equal(res.action, 'reverted');
    assert.equal(fs.readFileSync(path.join(repoDir, 'tests', 'invariants', 'core.test.mjs'), 'utf8'), origInv);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('原地日誌容量輪轉保留 inode 與限制檔案大小', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starter-kit-log-'));
  try {
    const logFile = path.join(dir, 'pipeline-gate.log');
    fs.writeFileSync(logFile, '[2026-01-01T00:00:00Z] line padding 0123456789\n'.repeat(200), 'utf8');
    const ino = fs.statSync(logFile).ino;
    const rot = rotateLogFileIfNeeded(logFile, { maxBytes: 4096, keepBytes: 1500 });
    assert.equal(rot.rotated, true);
    assert.ok(fs.statSync(logFile).size < 4096);
    assert.equal(fs.statSync(logFile).ino, ino);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
