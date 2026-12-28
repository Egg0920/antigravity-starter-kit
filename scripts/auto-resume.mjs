#!/usr/bin/env node
/**
 * 額度恢復自動續跑守護腳本（Auto-Resume on Quota Recovery，零 Token）
 *
 * 解決 IDE / 代理進程因額度耗盡休眠後無法自醒的問題：由外部排程（remote-agent-bot 每 5 分鐘輪詢，
 * 或任何 cron / LaunchAgent）呼叫本腳本，讀取 `.agent/state/active-task.json` 檢查點並直接接續未完成步驟。
 *
 * 狀態機：IN_PROGRESS / PAUSED_QUOTA → (續跑) → COMPLETED | BLOCKED
 *  - 命中 429 / Quota exceeded / Rate limit / RESOURCE_EXHAUSTED → PAUSED_QUOTA，指數退避 5→10→15 分鐘（上限 15）
 *  - 非額度失敗累計 3 次 → BLOCKED（重試熔斷，停止自動派發並通知人工）
 *  - IN_PROGRESS 但心跳逾時（預設 20 分鐘無更新）視為進程被中斷，自動接手
 *  - 全數完成且驗收指令通過 → COMPLETED + 單次 Telegram 通知（notifiedAt 防重複）
 *
 * 用法：node scripts/auto-resume.mjs [--state <path>] [--dry-run]
 * 環境變數：AUTO_RESUME_QUOTA_PROBE_CMD（退出碼 0 代表額度可用，選填）、AUTO_RESUME_STALE_MS、
 *           QUEUE_DISABLE_TELEGRAM=1（停用推播）、TELEGRAM_BOT_TOKEN / ALLOWED_USER_IDS（推播）。
 * 安全：步驟指令僅允許 npm / node / npx 開頭，以 execFile 執行（不經 shell），防止檢查點檔被注入任意指令。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DEFAULT_STATE_FILE = path.join(ROOT, '.agent', 'state', 'active-task.json');

export const RESUMABLE = new Set(['IN_PROGRESS', 'PAUSED_QUOTA']);
export const QUOTA_ERROR_RE = /\b429\b|quota\s*exceeded|rate[\s_-]*limit|RESOURCE_EXHAUSTED|too\s+many\s+requests/i;
export const BACKOFF_BASE_MS = 5 * 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
export const MAX_NON_QUOTA_FAILURES = 3;
const ALLOWED_BIN = new Set(['npm', 'node', 'npx']);
const STEP_TIMEOUT_MS = 15 * 60_000;

/** 指數退避：5 → 10 → 15 分鐘封頂 */
export function backoffMs(retryCount) {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, retryCount - 1), BACKOFF_MAX_MS);
}

/** 原子寫入（.tmp + rename） */
export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 單一實例鎖（wx 建立；超過 30 分鐘視為殘留鎖） */
function acquireLock(file) {
  const lock = `${file}.lock`;
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs < 30 * 60_000) return null;
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    } catch {
      return null;
    }
  }
  return () => fs.rmSync(lock, { force: true });
}

/** 預設步驟執行器：驗證白名單後以 execFile 執行，回傳 { code, output } */
export function defaultExecutor(command, cwd = ROOT) {
  const [bin, ...args] = String(command || '').trim().split(/\s+/);
  if (!ALLOWED_BIN.has(bin)) {
    return Promise.resolve({ code: 126, output: `指令不在白名單（僅允許 npm/node/npx）：${bin}` });
  }
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: STEP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout || ''}\n${stderr || ''}`.trim().slice(-1500);
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, output });
    });
  });
}

/** 額度探針：未設定探針指令視為可用（直接嘗試，429 會再次退避） */
export async function defaultProbe(executor = defaultExecutor) {
  const cmd = process.env.AUTO_RESUME_QUOTA_PROBE_CMD;
  if (!cmd) return true;
  return (await executor(cmd)).code === 0;
}

/** Telegram 推播（純 HTTP，失敗不影響主流程） */
export async function defaultNotify(message) {
  if (process.env.QUEUE_DISABLE_TELEGRAM === '1') return;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const users = (process.env.ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!token || users.length === 0) return;
  for (const chat_id of users) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text: message }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch { /* 推播失敗不中斷 */ }
  }
}

/** 載入 remote-agent-bot/.env（若存在；不覆蓋既有環境變數） */
function loadBotEnv() {
  const p = path.join(ROOT, 'remote-agent-bot', '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

/**
 * 執行一次續跑巡檢。回傳 { action, ... }：
 * idle | waiting | busy | resumed | paused_quota | blocked | completed
 */
export async function runOnce({
  stateFile = DEFAULT_STATE_FILE,
  executor = defaultExecutor,
  probe = () => defaultProbe(executor),
  notify = defaultNotify,
  now = () => Date.now(),
  staleMs = Number(process.env.AUTO_RESUME_STALE_MS || 20 * 60_000),
  dryRun = false,
} = {}) {
  const state = readState(stateFile);
  if (!state || !RESUMABLE.has(state.status)) return { action: 'idle', status: state?.status ?? null };

  const t = now();
  if (state.status === 'PAUSED_QUOTA' && state.nextRetryAt && t < Date.parse(state.nextRetryAt)) {
    return { action: 'waiting', nextRetryAt: state.nextRetryAt };
  }
  // IN_PROGRESS 且心跳仍新鮮 → 代理仍在工作，不搶執行
  if (state.status === 'IN_PROGRESS' && t - Date.parse(state.updatedAt || 0) < staleMs) {
    return { action: 'busy' };
  }
  if (dryRun) return { action: 'dry_run', remaining: (state.remainingSteps || []).length };

  const release = acquireLock(stateFile);
  if (!release) return { action: 'busy', reason: 'locked' };
  try {
    const save = (patch) => {
      Object.assign(state, patch, { updatedAt: new Date(now()).toISOString() });
      writeState(stateFile, state);
    };

    if (state.status === 'PAUSED_QUOTA' && !(await probe())) {
      const retryCount = (state.retryCount || 0) + 1;
      save({ retryCount, nextRetryAt: new Date(now() + backoffMs(retryCount)).toISOString() });
      return { action: 'paused_quota', reason: 'probe_failed', retryCount };
    }

    save({ status: 'IN_PROGRESS', resumedAt: new Date(now()).toISOString(), nextRetryAt: null });
    state.completedSteps ||= [];
    state.remainingSteps ||= [];

    // 逐步續跑；每步完成即落盤（Checkpointing）
    while (state.remainingSteps.length > 0) {
      const step = state.remainingSteps[0];
      const { code, output } = await executor(step.command);
      if (code === 0) {
        state.completedSteps.push({ ...step, completedAt: new Date(now()).toISOString() });
        state.remainingSteps.shift();
        save({ currentStep: state.remainingSteps[0]?.id ?? null, nextCommand: state.remainingSteps[0]?.command ?? null, lastError: null });
        continue;
      }
      if (QUOTA_ERROR_RE.test(output)) {
        const retryCount = (state.retryCount || 0) + 1;
        save({
          status: 'PAUSED_QUOTA', retryCount, lastError: output.slice(-500),
          nextRetryAt: new Date(now() + backoffMs(retryCount)).toISOString(),
        });
        return { action: 'paused_quota', stepId: step.id, retryCount };
      }
      const failures = (state.failureCount || 0) + 1;
      if (failures >= MAX_NON_QUOTA_FAILURES) {
        save({ status: 'BLOCKED', failureCount: failures, lastError: output.slice(-500) });
        await notify(`⛔ 任務 ${state.taskId} 於步驟 ${step.id} 連續失敗 ${failures} 次，已熔斷（BLOCKED），需人工介入。`);
        return { action: 'blocked', stepId: step.id };
      }
      save({ failureCount: failures, lastError: output.slice(-500) });
      return { action: 'resumed', stepId: step.id, failed: true, failureCount: failures };
    }

    // 全部步驟完成 → 驗收
    if (state.verifyCommand) {
      const v = await executor(state.verifyCommand);
      if (v.code !== 0) {
        save({ status: 'BLOCKED', lastError: `驗收失敗：${v.output.slice(-400)}` });
        await notify(`⛔ 任務 ${state.taskId} 驗收未通過，已標記 BLOCKED。`);
        return { action: 'blocked', reason: 'verify_failed' };
      }
    }
    const shouldNotify = !state.notifiedAt;
    save({ status: 'COMPLETED', completedAt: new Date(now()).toISOString(), currentStep: null, nextCommand: null, retryCount: 0, ...(shouldNotify ? { notifiedAt: new Date(now()).toISOString() } : {}) });
    if (shouldNotify) await notify(`✅ 任務 ${state.taskId}「${state.title || ''}」已於額度恢復後自動續跑完成（COMPLETED）。`);
    return { action: 'completed', taskId: state.taskId };
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadBotEnv();
  const argv = process.argv.slice(2);
  const stateIdx = argv.indexOf('--state');
  const result = await runOnce({
    stateFile: stateIdx >= 0 ? path.resolve(argv[stateIdx + 1]) : DEFAULT_STATE_FILE,
    dryRun: argv.includes('--dry-run'),
  });
  console.log(JSON.stringify(result));
}
