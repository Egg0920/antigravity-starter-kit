/**
 * 額度恢復自動續跑（scripts/auto-resume.mjs）契約測試：PAUSED_QUOTA → IN_PROGRESS → COMPLETED
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runOnce, readState, writeState, backoffMs } from '../../scripts/auto-resume.mjs';

function setup(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-resume-'));
  const file = path.join(dir, 'active-task.json');
  writeState(file, {
    schemaVersion: 1, taskId: 't1', title: '模擬任務', updatedAt: new Date(0).toISOString(),
    completedSteps: [{ id: 's1', command: 'node a' }],
    remainingSteps: [{ id: 's2', command: 'node b' }, { id: 's3', command: 'node c' }],
    verifyCommand: 'npm run verify', ...state,
  });
  return file;
}

test('PAUSED_QUOTA 且退避時間已到 → 讀取斷點續跑剩餘步驟並標記 COMPLETED，僅通知一次', async () => {
  const file = setup({ status: 'PAUSED_QUOTA', retryCount: 1, nextRetryAt: new Date(0).toISOString() });
  const ran = []; const msgs = [];
  const r = await runOnce({
    stateFile: file, probe: async () => true,
    executor: async (c) => { ran.push(c); return { code: 0, output: '' }; },
    notify: async (m) => msgs.push(m),
  });
  assert.equal(r.action, 'completed');
  assert.deepEqual(ran, ['node b', 'node c', 'npm run verify']); // 不重跑 s1
  const s = readState(file);
  assert.equal(s.status, 'COMPLETED');
  assert.equal(s.completedSteps.length, 3);
  assert.equal(msgs.length, 1);
  // 再跑一次不得重複執行或通知
  assert.equal((await runOnce({ stateFile: file, notify: async (m) => msgs.push(m) })).action, 'idle');
  assert.equal(msgs.length, 1);
});

test('遇到 429 → 轉 PAUSED_QUOTA 並指數退避，未到時間不執行', async () => {
  const file = setup({ status: 'IN_PROGRESS' });
  const r = await runOnce({ stateFile: file, executor: async () => ({ code: 1, output: '429 Quota exceeded' }), notify: async () => {} });
  assert.equal(r.action, 'paused_quota');
  const s = readState(file);
  assert.equal(s.status, 'PAUSED_QUOTA');
  assert.equal(s.remainingSteps.length, 2); // 斷點保留
  assert.equal((await runOnce({ stateFile: file, notify: async () => {} })).action, 'waiting');
  assert.deepEqual([1, 2, 3, 9].map(backoffMs), [300000, 600000, 900000, 900000]);
});

test('探針回報額度仍不足 → 維持 PAUSED_QUOTA 並延後；IN_PROGRESS 心跳新鮮不搶跑', async () => {
  const f1 = setup({ status: 'PAUSED_QUOTA', nextRetryAt: new Date(0).toISOString() });
  const r = await runOnce({ stateFile: f1, probe: async () => false, executor: async () => assert.fail('不應執行') });
  assert.equal(r.action, 'paused_quota');
  const f2 = setup({ status: 'IN_PROGRESS', updatedAt: new Date().toISOString() });
  assert.equal((await runOnce({ stateFile: f2, executor: async () => assert.fail('不應執行') })).action, 'busy');
});

test('非額度失敗累計 3 次 → BLOCKED 熔斷；非白名單指令被拒絕', async () => {
  const file = setup({ status: 'IN_PROGRESS' });
  const msgs = [];
  for (let i = 0; i < 3; i++) {
    await runOnce({ stateFile: file, staleMs: 0, executor: async () => ({ code: 2, output: 'boom' }), notify: async (m) => msgs.push(m) });
  }
  assert.equal(readState(file).status, 'BLOCKED');
  assert.equal(msgs.length, 1);
  const { defaultExecutor } = await import('../../scripts/auto-resume.mjs');
  assert.equal((await defaultExecutor('rm -rf /tmp/x')).code, 126);
});
